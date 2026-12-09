// Wiring: one ProxyResponder per daemon with the real dependencies (chat.db,
// Messages.app, the agent's provider and approval broker, WS hub, Pulse delivery),
// plus the bus subscriptions:
//   approval_changed → responder (send/deny drafts) + phone notification for new drafts
//   tool_called      → send_imessage calls are written to imessage_log
//   every 5 s        → kill switch off ⇒ cancel every queued auto-send
import type { Approval, ToolCallRecord } from "@jarvis/core";
import { handleKey, readThread, sendIMessage } from "@jarvis/connectors";
import { DEFAULT_MODEL, findModel } from "@jarvis/shared";
import * as repo from "../db/repo";
import { bus } from "../core/bus";
import { hostLog, trackedSetInterval } from "../core/host";
import { hub } from "../server/ws";
import { textContact, type TextContactInput, type TextContactResult } from "./outbound";
import { IMESSAGE_REPLY_TOOL, ProxyResponder, TEXT_CONTACT_TOOL, type IMessageWsEvent, type ResponderDeps } from "./responder";
import { getIMessageSettings } from "./settings";
import { addLog } from "./store";
import type { AddressBookHit } from "./contacts-resolve";

const SCOPE = "imessage";
export const IMESSAGE_WS_KIND = "imessage";

type AnyMod = Record<string, unknown>;
const agent = () => import("../agent") as Promise<AnyMod>;

function mainModel(): string {
  try {
    const v = repo.getSetting<unknown>("agent.model", null);
    if (typeof v === "string" && findModel(v)) return findModel(v)!.id;
  } catch {
    /* default */
  }
  return DEFAULT_MODEL;
}

/** Drafts go to real people: they get the same thinking effort as chat, not the utility default. */
function mainEffort(): "low" | "medium" | "high" | "xhigh" | "max" | undefined {
  try {
    const v = repo.getSetting<unknown>("agent.effort", null);
    if (v === "low" || v === "medium" || v === "high" || v === "xhigh" || v === "max") return v;
  } catch {
    /* default */
  }
  return undefined;
}

export function emitIMessageEvent(ev: IMessageWsEvent): void {
  try {
    hub.global(IMESSAGE_WS_KIND, ev);
  } catch (e) {
    hostLog(SCOPE, "debug", "ws emit failed", { error: e });
  }
}

/** The real dependencies (exported so routes/tests can reuse pieces). */
export function realResponderDeps(): ResponderDeps {
  return {
    now: () => Date.now(),
    setTimer: (fn, ms) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
    settings: getIMessageSettings,
    readThread: async (key, n) => {
      try {
        return await readThread(key, n);
      } catch (e) {
        hostLog(SCOPE, "warn", "readThread failed; drafting without history", { error: e });
        return [];
      }
    },
    send: (target, text, opts) => sendIMessage(target, text, opts),
    complete: async (opts) => {
      const mod = await agent();
      const getProvider = mod.getProvider as (() => { complete: (o: unknown) => Promise<{ text: string; json?: unknown }> }) | undefined;
      if (typeof getProvider !== "function") throw new Error("agent provider not available");
      return getProvider().complete({ model: mainModel(), effort: mainEffort() ?? "medium", system: opts.system, prompt: opts.prompt, jsonSchema: opts.jsonSchema, maxTokens: opts.maxTokens });
    },
    requestApproval: async (req) => {
      const mod = await agent();
      const broker = (mod.getApprovalBroker as () => { request: (r: unknown) => Promise<Approval> })();
      return broker.request(req);
    },
    resolveApproval: async (id, status, via) => {
      const mod = await agent();
      return (mod.resolveApproval as (i: string, s: string, v: string) => Promise<unknown>)(id, status, via);
    },
    emit: emitIMessageEvent,
    log: (level, msg, extra) => hostLog(SCOPE, level, msg, extra),
  };
}

// ---------------------------------------------------------------------------
// notifications for new drafts (D)
// ---------------------------------------------------------------------------

export type NotifyFn = (input: { text: string; channel: string; source: string; urgency?: "low" | "normal" | "high" }) => Promise<unknown>;
export const APPROVAL_NOTIFY_CHANNELS = ["push", "telegram"] as const;

export function approvalNotificationText(a: Approval): string {
  const kind = a.toolName === IMESSAGE_REPLY_TOOL ? "iMessage reply waiting" : "Text waiting";
  return `${kind}: ${a.effect}\nReply "approve ${a.code}" to send or "deny ${a.code}".`;
}

/** Deliver a phone notification for a NEW imessage_reply / text_contact approval. Returns the channels tried. */
export async function notifyApprovalCreated(a: Approval, notify: NotifyFn): Promise<string[]> {
  if (a.status !== "pending" || (a.toolName !== IMESSAGE_REPLY_TOOL && a.toolName !== TEXT_CONTACT_TOOL)) return [];
  const text = approvalNotificationText(a);
  const tried: string[] = [];
  for (const channel of APPROVAL_NOTIFY_CHANNELS) {
    tried.push(channel);
    try {
      await notify({ text, channel, source: `imessage:${a.toolName}`, urgency: "normal" });
    } catch (e) {
      hostLog(SCOPE, "warn", `approval notification on ${channel} failed`, { error: e });
    }
  }
  return tried;
}

async function pulseNotify(input: Parameters<NotifyFn>[0]): Promise<unknown> {
  const mod = (await import("../pulse")) as AnyMod;
  const fn = mod.deliverNotification as NotifyFn | undefined;
  if (typeof fn !== "function") throw new Error("pulse deliverNotification unavailable");
  return fn(input);
}

// ---------------------------------------------------------------------------
// send_imessage → imessage_log
// ---------------------------------------------------------------------------

export function logSendImessageCall(record: ToolCallRecord): boolean {
  if (record.toolName !== "send_imessage") return false;
  const input = (record.input ?? {}) as { to?: unknown; text?: unknown };
  const handle = typeof input.to === "string" ? handleKey(input.to) : "";
  if (!handle) return false;
  const denied = record.decision === "denied" || record.decision === "deny";
  addLog({
    direction: "out",
    handle,
    text: typeof input.text === "string" ? input.text : "",
    status: denied ? "denied" : record.isError ? "failed" : "sent",
    voice: "owner",
    approvalId: record.approvalId ?? null,
    reason: `send_imessage: ${record.outputSummary}`.slice(0, 500),
    at: record.startedAt,
  });
  return true;
}

// ---------------------------------------------------------------------------
// service
// ---------------------------------------------------------------------------

async function addressBookSearch(query: string): Promise<AddressBookHit[]> {
  const mod = await agent();
  const exec = mod.executeTool as ((name: string, input: unknown, actor: unknown) => Promise<{ content: { type: string; value?: unknown }[]; isError?: boolean }>) | undefined;
  if (typeof exec !== "function") return [];
  const r = await exec("contacts_search", { query, format: "json" }, { kind: "system" });
  if (r.isError) return [];
  const json = r.content.find((c) => c.type === "json")?.value;
  return Array.isArray(json) ? (json as AddressBookHit[]) : [];
}

class IMessageService {
  readonly responder: ProxyResponder;
  private offs: (() => void)[] = [];

  constructor(
    private readonly deps: ResponderDeps,
    private readonly notify: NotifyFn = pulseNotify,
  ) {
    this.responder = new ProxyResponder(deps);
  }

  start(): void {
    if (this.offs.length) return;
    this.offs.push(
      bus.on("approval_changed", async ({ approval }) => {
        if (approval.status === "pending") await notifyApprovalCreated(approval, this.notify);
        else await this.responder.onApprovalChanged(approval);
      }),
      bus.on("tool_called", ({ record }) => {
        try {
          logSendImessageCall(record);
        } catch (e) {
          hostLog(SCOPE, "warn", "could not log send_imessage", { error: e });
        }
      }),
      trackedSetInterval(SCOPE, () => this.enforceKillSwitch(), 5000),
    );
    void this.responder.recover().catch((e) => hostLog(SCOPE, "warn", "recover failed", { error: e }));
  }

  /** Cancels every queued auto-send when the kill switch is off. */
  enforceKillSwitch(): number {
    if (getIMessageSettings().enabled) return 0;
    return this.responder.cancelAllPending("disabled");
  }

  setEnabled(enabled: boolean): { enabled: boolean; cancelled: number } {
    repo.setSetting("imessage.enabled", enabled);
    const cancelled = enabled ? 0 : this.responder.cancelAllPending("disabled");
    hostLog(SCOPE, "info", `kill switch: iMessage ${enabled ? "enabled" : "disabled"}`, { cancelled });
    return { enabled, cancelled };
  }

  textContact(input: TextContactInput): Promise<TextContactResult> {
    return textContact(input, {
      settings: getIMessageSettings,
      policyOverride: () => {
        const v = repo.getSetting<unknown>(`policy.${TEXT_CONTACT_TOOL}`, null);
        return v === "auto" || v === "ask" || v === "deny" ? v : undefined;
      },
      requestApproval: (req) => this.deps.requestApproval(req),
      deliver: (e, opts) => this.responder.deliver(e, opts),
      searchAddressBook: addressBookSearch,
      emit: emitIMessageEvent,
    });
  }

  stop(): void {
    for (const off of this.offs) off();
    this.offs = [];
    this.responder.stop();
  }
}

let service: IMessageService | null = null;

export function getIMessageService(): IMessageService {
  if (!service) service = new IMessageService(realResponderDeps());
  return service;
}

/** Tests: install a service with injected deps (replaces the singleton). */
export function __setIMessageServiceForTests(deps: ResponderDeps, notify?: NotifyFn): IMessageService {
  service?.stop();
  service = new IMessageService(deps, notify);
  return service;
}

export function startIMessageService(): IMessageService {
  const s = getIMessageService();
  s.start();
  return s;
}

export function stopIMessageService(): void {
  service?.stop();
  service = null;
}

export type { IMessageService };
