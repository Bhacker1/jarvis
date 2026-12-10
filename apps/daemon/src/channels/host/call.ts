// `call` Channel — "notify" delivered as a call through the calls module (a PWA
// ring, or a Bland phone call for urgency high). Notify-only (inbound false):
// the owner talks back on the call itself (the PWA's /say loop or the phone),
// not through this channel. Listing "call" in pulse.channels lets Pulse ring
// the owner for what it would otherwise notify.
import type { Channel, ChannelCapabilities, ConnectorContext, ConnectorStatus, InboundMessage, OutboundMessage } from "@jarvis/core";
import { plainText } from "../text";

export const CALL_CHANNEL_ID = "call";
export const CALL_TEXT_MAX = 600;

export interface CallChannelDeps {
  placeCall(opts: { message: string; urgency?: "low" | "normal" | "high"; source: string }): Promise<{ ok: true; call: { id: string } } | { ok: false; reason: string }>;
  readiness(): ConnectorStatus;
}

async function defaultDeps(): Promise<CallChannelDeps> {
  const calls = await import("../../calls");
  const { callsReadiness } = await import("../../calls/connector");
  return {
    placeCall: (o) => calls.placeCall({ ...o, interactive: true }),
    readiness: callsReadiness,
  };
}

export class CallChannel implements Channel {
  readonly id = CALL_CHANNEL_ID;
  readonly name = "Call (JARVIS calling)";
  readonly capabilities: ChannelCapabilities = { markdown: "none", maxLength: CALL_TEXT_MAX, images: false, inbound: false };
  readonly requirements = [];
  private ctx: ConnectorContext | null = null;
  private deps: Promise<CallChannelDeps>;

  constructor(deps?: CallChannelDeps) {
    this.deps = deps ? Promise.resolve(deps) : defaultDeps();
  }

  async status(): Promise<ConnectorStatus> {
    try {
      return (await this.deps).readiness();
    } catch (e) {
      return { state: "error", detail: `calls unavailable: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  start(ctx: ConnectorContext, _onInbound: (m: InboundMessage) => void): void {
    this.ctx = ctx;
  }

  stop(): void {
    /* nothing running */
  }

  /** `target` is ignored (the owner is the only callee). Throws when the call was not placed. */
  async send(_target: string | undefined, msg: OutboundMessage): Promise<void> {
    const message = plainText(msg.text ?? "").replace(/\s*\n\s*/g, " ").trim();
    if (!message) return;
    const r = await (await this.deps).placeCall({ message, urgency: msg.urgency, source: "channel" });
    if (!r.ok) throw new Error(`call not placed: ${r.reason}`);
    this.ctx?.log("debug", "call placed", { call: r.call.id, urgency: msg.urgency ?? "normal" });
  }

  allowlist(): string[] {
    return [];
  }
}
