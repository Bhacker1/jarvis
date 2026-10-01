// `push` Channel — Web Push to every subscribed device (Mark I `push` module).
// Notify-only: inbound is false. Markdown is flattened and the body capped so
// iOS/Android notification centres show it whole.
import type { Channel, ChannelCapabilities, ConnectorContext, ConnectorStatus, InboundMessage, OutboundMessage } from "@jarvis/core";
import { plainText, truncateText } from "../text";

export const PUSH_TITLE = "JARVIS";
export const PUSH_BODY_MAX = 500;
export const PUSH_TAG = "jarvis";

export interface PushPayloadLike {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

export interface PushDeps {
  sendPushToAll: (payload: PushPayloadLike) => Promise<unknown>;
  subscriptionCount: () => number;
}

async function defaultDeps(): Promise<PushDeps> {
  const push = await import("../../push");
  const repo = await import("../../db/repo");
  return {
    sendPushToAll: (p) => push.sendPushToAll(p),
    subscriptionCount: () => repo.listPushSubscriptions().length,
  };
}

/** Build the payload the service worker renders. Exported for tests. */
export function pushPayload(msg: OutboundMessage, target?: string): PushPayloadLike {
  const body = truncateText(plainText(msg.text ?? "").replace(/\s*\n\s*/g, " "), PUSH_BODY_MAX);
  return {
    title: msg.urgency === "high" ? `${PUSH_TITLE} — attention` : PUSH_TITLE,
    body,
    url: target && target.startsWith("/") ? target : "/",
    tag: msg.urgency === "high" ? `${PUSH_TAG}-high` : PUSH_TAG,
  };
}

export class PushChannel implements Channel {
  readonly id = "push";
  readonly name = "Web push";
  readonly capabilities: ChannelCapabilities = { markdown: "none", maxLength: PUSH_BODY_MAX, images: false, inbound: false };
  readonly requirements = [];
  private ctx: ConnectorContext | null = null;
  private deps: Promise<PushDeps>;

  constructor(deps?: PushDeps) {
    this.deps = deps ? Promise.resolve(deps) : defaultDeps();
  }

  async status(): Promise<ConnectorStatus> {
    try {
      const n = (await this.deps).subscriptionCount();
      if (n <= 0) return { state: "needs_setup", detail: "No device is subscribed — open the Control Center on your phone and enable notifications." };
      return { state: "ready", detail: `${n} device${n === 1 ? "" : "s"} subscribed.` };
    } catch (e) {
      return { state: "error", detail: `Push unavailable: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  start(ctx: ConnectorContext, _onInbound: (m: InboundMessage) => void): void {
    this.ctx = ctx;
  }

  stop(): void {
    /* nothing running */
  }

  /** `target` may be a relative URL the notification should open ("/pulse"); anything else is ignored. */
  async send(target: string | undefined, msg: OutboundMessage): Promise<void> {
    const payload = pushPayload(msg, target);
    if (!payload.body) return;
    const deps = await this.deps;
    if (deps.subscriptionCount() <= 0) throw new Error("No push subscriptions — enable notifications in the Control Center PWA first.");
    await deps.sendPushToAll(payload);
    this.ctx?.log("debug", "push sent", { chars: payload.body.length, urgency: msg.urgency ?? "normal" });
  }

  allowlist(): string[] {
    return [];
  }
}
