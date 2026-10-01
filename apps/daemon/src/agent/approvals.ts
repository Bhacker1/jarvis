// PersistedApprovalBroker (MK2-SPEC §4 step 2, §9, §13).
//
// Wraps @jarvis/core's InMemoryApprovalBroker (which owns the waiters) and
// keeps the `approvals` table as the source of truth:
//   request()  → DB row (id + 4-char code come from the DB) → mirrored in memory → onChange
//   resolve()  → memory (wakes waiters) → DB update → onChange
//   expire     → every minute: in-memory stale → DB; then any DB-only overdue rows
//   restore()  → at boot, pending rows are loaded so `waitFor` works after a restart
// The host passes `onChange` to broadcast (WS global `approval` + bus approval_changed).
import {
  InMemoryApprovalBroker,
  DEFAULT_APPROVAL_TIMEOUT_MS,
  type Approval,
  type ApprovalBroker,
  type ApprovalRequest,
  type ApprovalResolution,
  type ApprovalStatus,
} from "@jarvis/core";
import * as mk2 from "../db/repo-mk2";
import { sqlite } from "../db/client";
import { hostLog, trackedSetInterval } from "../core/host";

/** repo-mk2 returns the @jarvis/shared zod shape (`input?: unknown`); core's Approval requires `input`. */
const asCore = (a: mk2Approval): Approval => ({ ...a, input: a.input ?? null });
type mk2Approval = ReturnType<typeof mk2.getApproval> extends infer T | null ? NonNullable<T> : never;

export interface PersistedApprovalBrokerOptions {
  /** Default timeout (ms) for new approvals; a function is re-read per request (settings). */
  defaultTimeoutMs?: number | (() => number);
  /** Fired on create / resolve / expire with the persisted row. Must not throw (errors are logged). */
  onChange?: (approval: Approval, change: "created" | "resolved" | "expired") => void;
  now?: () => number;
  /** Expiry sweep interval. Default 60 s; 0 disables the timer (tests). */
  sweepIntervalMs?: number;
}

export class PersistedApprovalBroker implements ApprovalBroker {
  private readonly inner: InMemoryApprovalBroker;
  private readonly now: () => number;
  private readonly onChangeHook?: PersistedApprovalBrokerOptions["onChange"];
  private readonly timeout: () => number;
  private stopSweep: (() => void) | null = null;
  /** Approvals we are currently writing to the DB from request(); suppresses the inner "created" echo. */
  private syncing = false;

  constructor(opts: PersistedApprovalBrokerOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.onChangeHook = opts.onChange;
    const t = opts.defaultTimeoutMs;
    this.timeout = typeof t === "function" ? t : () => (typeof t === "number" && t > 0 ? t : DEFAULT_APPROVAL_TIMEOUT_MS);
    this.inner = new InMemoryApprovalBroker({
      defaultTimeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS,
      now: this.now,
      onChange: (a) => this.onInnerChange(a),
    });
    const sweep = opts.sweepIntervalMs ?? 60_000;
    if (sweep > 0) this.stopSweep = trackedSetInterval("approvals", () => this.sweep(), sweep);
  }

  /** Current default timeout in ms (settings `approvals.timeoutMin`). */
  defaultTimeoutMs(): number {
    try {
      const v = this.timeout();
      return Number.isFinite(v) && v > 0 ? v : DEFAULT_APPROVAL_TIMEOUT_MS;
    } catch {
      return DEFAULT_APPROVAL_TIMEOUT_MS;
    }
  }

  async request(input: ApprovalRequest): Promise<Approval> {
    if (!input || typeof input.toolName !== "string" || !input.toolName) {
      throw new TypeError("ApprovalBroker.request: toolName is required");
    }
    const timeoutMs = input.timeoutMs && input.timeoutMs > 0 ? input.timeoutMs : this.defaultTimeoutMs();
    const row = asCore(mk2.createApproval({
      toolName: input.toolName,
      input: input.input,
      effect: input.effect,
      risk: input.risk,
      actor: input.actor,
      timeoutMs,
    }));
    this.syncing = true;
    try {
      this.inner.restore(row);
    } finally {
      this.syncing = false;
    }
    this.notify(row, "created");
    return { ...row };
  }

  waitFor(id: string, timeoutMs?: number, signal?: AbortSignal): Promise<ApprovalStatus> {
    this.ensureLoaded(id);
    return this.inner.waitFor(id, timeoutMs, signal);
  }

  async resolve(idOrCode: string, status: ApprovalResolution, via: string): Promise<Approval | null> {
    if (typeof idOrCode !== "string" || !idOrCode.trim()) return null;
    const key = idOrCode.trim();
    // Make sure the target (by id or code) is in memory so waiters/onChange fire.
    if (!this.inner.get(key)) {
      const row = mk2.findPendingApproval(key);
      if (row) this.inner.restore(asCore(row));
    }
    const resolved = await this.inner.resolve(key, status, via);
    if (resolved) {
      const fresh = mk2.getApproval(resolved.id);
      return fresh ? asCore(fresh) : resolved;
    }
    // Nothing pending in memory; maybe a DB-only row (e.g. created by a previous process).
    const db = mk2.findPendingApproval(key);
    if (!db) return null;
    if (status === "expired") {
      const expired = this.expireRow(db.id, via);
      if (expired) this.notify(expired, "expired");
      return expired;
    }
    const updated = mk2.resolveApproval(db.id, status, via);
    if (!updated) return null;
    const core = asCore(updated);
    this.notify(core, "resolved");
    return core;
  }

  listPending(): Approval[] {
    const rows = mk2.listPendingApprovals().map(asCore);
    for (const r of rows) if (!this.inner.get(r.id)) this.inner.restore(r);
    return rows;
  }

  get(id: string): Approval | undefined {
    const mem = this.inner.get(id);
    if (mem) return mem;
    const row = mk2.getApproval(id);
    return row ? asCore(row) : undefined;
  }

  /** Pending + recent history (newest first). */
  list(limit = 100): Approval[] {
    return mk2.listApprovals(limit).map(asCore);
  }

  /** Load pending rows from the DB (boot). Returns how many were restored. */
  restore(): number {
    let n = 0;
    for (const a of mk2.listPendingApprovals().map(asCore)) {
      if (!this.inner.get(a.id)) {
        this.inner.restore(a);
        n++;
      }
    }
    return n;
  }

  /** Expire overdue approvals in memory (broadcasting) and in the DB. Returns the total expired. */
  sweep(): number {
    let n = 0;
    try {
      n += this.inner.expireStale(); // → onInnerChange → DB + notify
    } catch (e) {
      hostLog("approvals", "warn", "in-memory expiry failed", { error: e });
    }
    try {
      n += mk2.expireApprovals(this.now());
    } catch (e) {
      hostLog("approvals", "warn", "db expiry failed", { error: e });
    }
    return n;
  }

  stop(): void {
    this.stopSweep?.();
    this.stopSweep = null;
  }

  // -------------------------------------------------------------------------

  private ensureLoaded(id: string): void {
    if (this.inner.get(id)) return;
    const row = mk2.getApproval(id);
    if (row) this.inner.restore(asCore(row));
  }

  /** Inner broker changed an approval: persist (unless we just created it) and broadcast. */
  private onInnerChange(a: Approval): void {
    if (this.syncing) return;
    if (a.status === "pending") return; // only request() creates, and it notifies itself
    let persisted: Approval | null = null;
    try {
      if (a.status === "expired") {
        persisted = this.expireRow(a.id, a.resolvedVia ?? "timeout");
      } else {
        const r = mk2.resolveApproval(a.id, a.status, a.resolvedVia ?? "web");
        persisted = r ? asCore(r) : null;
      }
    } catch (e) {
      hostLog("approvals", "error", `could not persist approval ${a.id} → ${a.status}`, { error: e });
    }
    // If the DB already had it resolved (race / restart), still broadcast the in-memory state.
    this.notify(persisted ?? a, a.status === "expired" ? "expired" : "resolved");
  }

  /** Mark one pending row expired (repo-mk2 only has the bulk sweep). */
  private expireRow(id: string, via: string): Approval | null {
    try {
      sqlite
        .query("UPDATE approvals SET status = 'expired', resolved_at = ?1, resolved_via = ?2 WHERE id = ?3 AND status = 'pending'")
        .run(this.now(), via || "timeout", id);
    } catch (e) {
      hostLog("approvals", "error", `could not expire approval ${id}`, { error: e });
    }
    const row = mk2.getApproval(id);
    return row ? asCore(row) : null;
  }

  private notify(a: Approval, change: "created" | "resolved" | "expired"): void {
    if (!this.onChangeHook) return;
    try {
      this.onChangeHook({ ...a }, change);
    } catch (e) {
      hostLog("approvals", "warn", "onChange hook threw", { error: e });
    }
  }
}
