// Small shared pieces for the channel implementations: a ctx holder with a clear
// "not started" error, allowlist-aware target resolution and inbound dispatch.
import type { ConnectorContext, InboundMessage, OutboundMessage } from "@jarvis/core";
import { getAllowlist, getOwner, isAllowed, sameSender } from "./pairing";

export class ChannelBase {
  protected ctx: ConnectorContext | null = null;
  protected onInbound: ((m: InboundMessage) => void) | null = null;
  constructor(public readonly id: string) {}

  /** The context captured by start(); throws a clear error before start. */
  protected requireCtx(): ConnectorContext {
    if (!this.ctx) throw new Error(`${this.id} channel has not been started (start() stores the context needed to send).`);
    return this.ctx;
  }

  /** Remember the context without starting anything (so send() works for notify-only use). */
  attach(ctx: ConnectorContext): void {
    this.ctx = ctx;
  }

  allowlist(): string[] {
    return this.ctx ? getAllowlist(this.ctx, this.id) : [];
  }

  /**
   * Resolve the destination: an explicit target must be allowlisted (or be the
   * owner's configured default, or the thread of an allowlisted inbound we are
   * replying to); undefined → the inbound's sender, else the configured owner
   * (`channels.<id>.owner`), else the first paired target.
   */
  protected resolveTarget(target: string | undefined, msg: OutboundMessage): string {
    const ctx = this.requireCtx();
    const allow = getAllowlist(ctx, this.id);
    const owner = getOwner(ctx, this.id);
    if (target === undefined || target === "") {
      const replySender = msg.replyTo?.channel === this.id ? msg.replyTo.senderId : undefined;
      const t = (replySender && isAllowed(ctx, this.id, replySender) ? replySender : undefined) ?? owner ?? allow[0];
      if (!t) throw new Error(`No ${this.id} recipient is paired yet; pair one via a pairing code in Connectors → Channels.`);
      return t;
    }
    const t = String(target);
    if (isAllowed(ctx, this.id, t) || (owner !== null && sameSender(this.id, t, owner))) return t;
    if (msg.replyTo && msg.replyTo.channel === this.id && (msg.replyTo.threadKey === t || sameSender(this.id, msg.replyTo.senderId, t)) && isAllowed(ctx, this.id, msg.replyTo.senderId)) return t;
    throw new Error(`${this.id}: target is not on the allowlist; only paired recipients can be messaged.`);
  }

  protected dispatch(m: InboundMessage): void {
    try {
      this.onInbound?.(m);
    } catch (e) {
      this.ctx?.log("error", `${this.id} inbound handler threw`, { error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Like dispatch(), but settles when the handler's returned promise does (at once for a void handler). Never rejects. */
  protected dispatchTracked(m: InboundMessage): Promise<void> {
    const fail = (e: unknown) => this.ctx?.log("error", `${this.id} inbound handler threw`, { error: e instanceof Error ? e.message : String(e) });
    try {
      // The host may return a promise (see Channel.start); anything else counts as handled now.
      const r: unknown = this.onInbound?.(m);
      if (r && typeof (r as { then?: unknown }).then === "function") return Promise.resolve(r as PromiseLike<unknown>).then(() => undefined, fail);
      return Promise.resolve();
    } catch (e) {
      fail(e);
      return Promise.resolve();
    }
  }

  protected logError(msg: string, e: unknown): void {
    this.ctx?.log("error", `${this.id}: ${msg}`, { error: e instanceof Error ? e.message : String(e) });
  }
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
