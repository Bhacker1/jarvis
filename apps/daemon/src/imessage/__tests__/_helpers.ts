// Shared stand-ins for the iMessage responder tests (no Mac, no provider, no network).
import type { Approval, ApprovalRequest } from "@jarvis/core";
import type { SendIMessageResult, ThreadMessage } from "@jarvis/connectors";
import type { IMessageWsEvent, ResponderDeps } from "../responder";
import { resolveIMessageSettings, type IMessageSettings } from "../settings";

export interface Harness {
  deps: ResponderDeps;
  settings: Record<string, unknown>;
  sent: { target: string; text: string; opts: { chatGuid?: string; service?: string } }[];
  prompts: { system: string; prompt: string }[];
  approvals: Approval[];
  events: IMessageWsEvent[];
  timers: { fn: () => void; ms: number; cancelled: boolean }[];
  /** Model answer (JSON object or raw text). */
  reply: unknown;
  thread: ThreadMessage[];
  clock: { now: number };
  /** Fire every live timer. */
  flush(): Promise<void>;
}

export function harness(overrides: Record<string, unknown> = {}): Harness {
  const h: Harness = {
    settings: { "imessage.enabled": true, timezone: "UTC", "channels.imessage.owner": "+15550000000", "imessage.autoSendDelaySec": 30, ...overrides },
    sent: [],
    prompts: [],
    approvals: [],
    events: [],
    timers: [],
    reply: { reply: "sounds good", needsOwner: false, reason: "simple" },
    thread: [],
    clock: { now: Date.UTC(2026, 5, 1, 12, 0) },
    async flush() {
      for (const t of [...h.timers]) {
        if (t.cancelled) continue;
        t.cancelled = true;
        t.fn();
      }
      await new Promise((r) => setTimeout(r, 5));
    },
    deps: null as unknown as ResponderDeps,
  };
  let n = 0;
  h.deps = {
    now: () => h.clock.now,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      h.timers.push(t);
      return () => void (t.cancelled = true);
    },
    settings: (): IMessageSettings => resolveIMessageSettings(<T,>(k: string, f: T) => (k in h.settings ? (h.settings[k] as T) : f)),
    readThread: async () => h.thread,
    send: async (target, text, opts): Promise<SendIMessageResult> => {
      h.sent.push({ target, text, opts });
      return { ok: true, service: "imessage", status: "delivered", chatRowId: 9000 + h.sent.length, target };
    },
    complete: async (o) => {
      h.prompts.push({ system: o.system, prompt: o.prompt });
      return typeof h.reply === "string" ? { text: h.reply } : { text: JSON.stringify(h.reply), json: h.reply };
    },
    requestApproval: async (req: ApprovalRequest): Promise<Approval> => {
      const a: Approval = { id: `ap_${++n}`, code: `C${n}`, toolName: req.toolName, input: req.input, effect: req.effect, risk: req.risk, actor: req.actor, status: "pending", createdAt: h.clock.now, expiresAt: h.clock.now + 60_000 };
      h.approvals.push(a);
      return a;
    },
    resolveApproval: async (id, status) => {
      const a = h.approvals.find((x) => x.id === id);
      if (a) a.status = status;
    },
    emit: (ev) => void h.events.push(ev),
    log: () => {},
  };
  return h;
}

let rowid = 100;
export function inbound(over: { text?: string; handle?: string; isGroup?: boolean; chatGuid?: string; isFromMe?: boolean; rowid?: number } = {}) {
  const handle = over.handle ?? "+15551234567";
  const isGroup = over.isGroup ?? false;
  return {
    channel: "imessage",
    senderId: handle,
    text: over.text ?? "are we still on for 7?",
    threadKey: over.chatGuid ?? handle,
    raw: {
      rowid: over.rowid ?? ++rowid,
      at: null,
      service: "iMessage",
      isGroup,
      chatGuid: over.chatGuid ?? (isGroup ? "iMessage;+;chat77" : `iMessage;-;${handle}`),
      chatIdentifier: handle,
      isFromMe: over.isFromMe ?? false,
      handleNorm: handle,
    },
  };
}
