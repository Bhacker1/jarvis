// Approval broker (spec §4 step 2, §9 "approve|deny <code>").
// The agent loop asks the broker for an Approval, emits `approval_required`,
// then awaits `waitFor`. UI / chat channels call `resolve(idOrCode, …)`.
// Hosts wrap InMemoryApprovalBroker with persistence (approvals table + WS).
import type { Actor, Approval, ApprovalStatus, ToolRisk } from "./types";
import { prefixedId, randomString } from "./util/ids";

/** Letters/digits that cannot be confused when read aloud or typed: no 0/O/1/I. */
export const APPROVAL_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const APPROVAL_CODE_LENGTH = 4;
/** Spec default: 30 minutes. */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 30 * 60 * 1000;

export interface ApprovalRequest {
  toolName: string;
  input: unknown;
  /** One-line human description of the effect (see policy.effectDescription). */
  effect: string;
  risk: ToolRisk;
  actor: Actor;
  /** Overrides the broker default; the approval expires after this. */
  timeoutMs?: number;
}

export type ApprovalResolution = Exclude<ApprovalStatus, "pending">;

export interface ApprovalBroker {
  /** Create a pending approval with a fresh human code. */
  request(input: ApprovalRequest): Promise<Approval>;
  /**
   * Block until the approval leaves `pending`, the timeout elapses (→ "expired"),
   * or `signal` aborts (→ "expired" with resolvedVia "cancelled"). Never throws.
   */
  waitFor(id: string, timeoutMs?: number, signal?: AbortSignal): Promise<ApprovalStatus>;
  /**
   * Resolve by id or by human code (case-insensitive; codes only match
   * pending approvals). Returns the updated approval, or null when nothing
   * pending matched.
   */
  resolve(idOrCode: string, status: ApprovalResolution, via: string): Promise<Approval | null>;
  listPending(): Approval[];
  get(id: string): Approval | undefined;
}

/** Generate a 4-char code from the unambiguous alphabet. */
export function generateApprovalCode(length = APPROVAL_CODE_LENGTH): string {
  return randomString(APPROVAL_CODE_ALPHABET, length);
}

/**
 * Compare a typed code with a stored one, tolerating 0↔O and 1↔I confusion.
 * (The alphabet contains neither, so any of those glyphs typed by a human is
 * a mistake we can't map to a unique letter; we simply never match them.)
 */
export function codesEqual(typed: string, stored: string): boolean {
  const t = typed.trim().toUpperCase();
  return t.length > 0 && t === stored.toUpperCase();
}

export interface InMemoryApprovalBrokerOptions {
  defaultTimeoutMs?: number;
  /** Clock, injectable for tests. */
  now?: () => number;
  /** Called on every create/resolve/expire so hosts can persist or broadcast. */
  onChange?: (approval: Approval) => void;
  /** Cap on retained resolved approvals (oldest dropped). Default 500. */
  maxHistory?: number;
}

interface Waiter {
  resolve: (status: ApprovalStatus) => void;
}

export class InMemoryApprovalBroker implements ApprovalBroker {
  private readonly approvals = new Map<string, Approval>();
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly defaultTimeoutMs: number;
  private readonly now: () => number;
  private readonly onChange?: (approval: Approval) => void;
  private readonly maxHistory: number;

  constructor(opts: InMemoryApprovalBrokerOptions = {}) {
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    this.now = opts.now ?? (() => Date.now());
    this.onChange = opts.onChange;
    this.maxHistory = opts.maxHistory ?? 500;
  }

  async request(input: ApprovalRequest): Promise<Approval> {
    if (!input || typeof input.toolName !== "string" || !input.toolName) {
      throw new TypeError("ApprovalBroker.request: toolName is required");
    }
    this.expireStale();
    const createdAt = this.now();
    const timeoutMs = input.timeoutMs ?? this.defaultTimeoutMs;
    const approval: Approval = {
      id: prefixedId("appr", createdAt),
      code: this.uniqueCode(),
      toolName: input.toolName,
      input: input.input,
      effect: input.effect,
      risk: input.risk,
      actor: input.actor,
      status: "pending",
      createdAt,
      resolvedAt: null,
      resolvedVia: null,
      expiresAt: createdAt + Math.max(0, timeoutMs),
    };
    this.approvals.set(approval.id, approval);
    this.trimHistory();
    this.notifyChange(approval);
    return approval;
  }

  waitFor(id: string, timeoutMs?: number, signal?: AbortSignal): Promise<ApprovalStatus> {
    const existing = this.approvals.get(id);
    if (!existing) return Promise.resolve("expired");
    if (existing.status !== "pending") return Promise.resolve(existing.status);

    const remainingByExpiry = existing.expiresAt - this.now();
    const wait = Math.max(0, Math.min(timeoutMs ?? remainingByExpiry, remainingByExpiry));

    if (signal?.aborted) {
      this.finish(existing, "expired", "cancelled");
      return Promise.resolve("expired");
    }

    return new Promise<ApprovalStatus>((resolvePromise) => {
      let settled = false;
      const waiter: Waiter = {
        resolve: (status) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolvePromise(status);
        },
      };
      const timer = setTimeout(() => {
        const a = this.approvals.get(id);
        if (a && a.status === "pending") this.finish(a, "expired", "timeout");
        else waiter.resolve(a?.status ?? "expired");
      }, wait);
      const onAbort = () => {
        const a = this.approvals.get(id);
        if (a && a.status === "pending") this.finish(a, "expired", "cancelled");
        else waiter.resolve(a?.status ?? "expired");
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const set = this.waiters.get(id);
        if (set) {
          set.delete(waiter);
          if (!set.size) this.waiters.delete(id);
        }
      };
      let set = this.waiters.get(id);
      if (!set) {
        set = new Set();
        this.waiters.set(id, set);
      }
      set.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async resolve(idOrCode: string, status: ApprovalResolution, via: string): Promise<Approval | null> {
    if (typeof idOrCode !== "string" || !idOrCode.trim()) return null;
    if (status !== "approved" && status !== "denied" && status !== "expired") {
      throw new TypeError(`ApprovalBroker.resolve: invalid status "${String(status)}"`);
    }
    this.expireStale();
    const key = idOrCode.trim();
    let target = this.approvals.get(key);
    if (!target) {
      for (const a of this.approvals.values()) {
        if (a.status === "pending" && codesEqual(key, a.code)) {
          target = a;
          break;
        }
      }
    }
    if (!target || target.status !== "pending") return null;
    this.finish(target, status, via);
    return target;
  }

  listPending(): Approval[] {
    this.expireStale();
    return [...this.approvals.values()].filter((a) => a.status === "pending").sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): Approval | undefined {
    return this.approvals.get(id);
  }

  /** All approvals (pending + recent history), newest first. */
  list(): Approval[] {
    return [...this.approvals.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Hosts restoring from persistence can seed pending approvals here (e.g.
   * after a daemon restart). Resolved approvals are stored as history.
   */
  restore(approval: Approval): void {
    this.approvals.set(approval.id, { ...approval });
  }

  /** Mark every pending approval past its expiresAt as expired. Returns how many. */
  expireStale(): number {
    const t = this.now();
    let n = 0;
    for (const a of this.approvals.values()) {
      if (a.status === "pending" && a.expiresAt <= t) {
        this.finish(a, "expired", "timeout");
        n++;
      }
    }
    return n;
  }

  private finish(a: Approval, status: ApprovalResolution, via: string): void {
    a.status = status;
    a.resolvedAt = this.now();
    a.resolvedVia = via;
    this.notifyChange(a);
    const set = this.waiters.get(a.id);
    if (set) {
      this.waiters.delete(a.id);
      for (const w of set) w.resolve(status);
    }
  }

  private uniqueCode(): string {
    const pendingCodes = new Set<string>();
    for (const a of this.approvals.values()) if (a.status === "pending") pendingCodes.add(a.code);
    for (let attempt = 0; attempt < 50; attempt++) {
      const code = generateApprovalCode();
      if (!pendingCodes.has(code)) return code;
    }
    // 32^4 ≈ 1M codes; collisions 50 times in a row means something is very wrong.
    return generateApprovalCode(APPROVAL_CODE_LENGTH + 2);
  }

  private trimHistory(): void {
    const resolved = [...this.approvals.values()].filter((a) => a.status !== "pending").sort((a, b) => a.createdAt - b.createdAt);
    const excess = resolved.length - this.maxHistory;
    for (let i = 0; i < excess; i++) this.approvals.delete(resolved[i]!.id);
  }

  private notifyChange(a: Approval): void {
    try {
      this.onChange?.({ ...a });
    } catch {
      // Host listener errors must never break the broker.
    }
  }
}
