// `web` Channel — the Control Center. Deliveries become WS global
// `notification` events ({text, urgency, source, at}); nothing else is persisted
// here (the agent module persists conversation messages itself). Inbound is not
// wired through this class: the UI talks to /api/agent directly.
import type { Channel, ChannelCapabilities, ConnectorContext, ConnectorStatus, InboundMessage, OutboundMessage } from "@jarvis/core";
import { hub } from "../../server/ws";
import { WEB_CAPABILITIES } from "../capabilities";

export const WEB_NOTIFICATION_KIND = "notification";
export const WEB_NOTIFICATION_SOURCE = "jarvis";

export interface WebNotification {
  text: string;
  urgency: "low" | "normal" | "high";
  source: string;
  at: number;
  /** Which channel/target the message was addressed to (for the UI to group). */
  target?: string;
  images?: number;
}

export type WebEmitter = (kind: string, data: unknown) => void;

export class WebChannel implements Channel {
  readonly id = "web";
  readonly name = "Control Center";
  readonly capabilities: ChannelCapabilities = { ...WEB_CAPABILITIES };
  readonly requirements = [];
  private ctx: ConnectorContext | null = null;
  private onInbound: ((m: InboundMessage) => void) | null = null;

  constructor(private readonly emit: WebEmitter = (kind, data) => hub.global(kind, data)) {}

  status(): ConnectorStatus {
    let clients = 0;
    try {
      clients = hub.size;
    } catch {
      /* hub unavailable in tests */
    }
    return { state: "ready", detail: clients ? `${clients} client${clients === 1 ? "" : "s"} connected.` : "Ready; no client connected right now (deliveries are shown on reconnect only if the UI replays them)." };
  }

  start(ctx: ConnectorContext, onInbound: (m: InboundMessage) => void): void {
    this.ctx = ctx;
    this.onInbound = onInbound;
  }

  stop(): void {
    this.onInbound = null;
  }

  /** Feed a message typed in the UI through the same inbound path as other channels (optional). */
  inbound(m: Omit<InboundMessage, "channel">): boolean {
    if (!this.onInbound) return false;
    this.onInbound({ ...m, channel: this.id });
    return true;
  }

  async send(target: string | undefined, msg: OutboundMessage): Promise<void> {
    const text = String(msg.text ?? "").trim();
    if (!text && !(msg.images?.length)) return;
    const payload: WebNotification = {
      text,
      urgency: msg.urgency ?? "normal",
      source: WEB_NOTIFICATION_SOURCE,
      at: Date.now(),
    };
    if (target) payload.target = target;
    if (msg.images?.length) payload.images = msg.images.length;
    this.emit(WEB_NOTIFICATION_KIND, payload);
    this.ctx?.log("debug", "web notification emitted", { chars: text.length, urgency: payload.urgency });
  }

  allowlist(): string[] {
    return [];
  }
}
