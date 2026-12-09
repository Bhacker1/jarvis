// `email` Channel — Gmail through the daemon's own Google OAuth (spec §9).
// Send: `gmailSend(to, subject, body)` to an allowlisted address (or the owner's
// own mailbox when nothing is paired). Inbound: poll `is:unread from:(<allowlisted>)`
// every 2 minutes while Google is connected; handled message ids live in setting
// `channels.email.seen` (capped). Pairing: the owner adds addresses in the
// Connectors page (allowlist setting / `POST /api/channels/email/allowlist`).
import type { Channel, ChannelCapabilities, ConnectorContext, ConnectorRequirement, ConnectorStatus, InboundMessage, OutboundMessage } from "@jarvis/core";
import { allowlistKey, getAllowlist } from "@jarvis/connectors";
import { rememberSeen, unseen } from "../seen";
import { isEmailAddress, parseAddress, plainText, subjectFor, truncateText } from "../text";

export const EMAIL_CHANNEL_ID = "email";
export const EMAIL_SEEN_KEY = "channels.email.seen";
export const EMAIL_ALLOWLIST_KEY = allowlistKey(EMAIL_CHANNEL_ID);
export const EMAIL_POLL_MS = 2 * 60_000;
export const EMAIL_SEARCH_MAX = 20;
export const EMAIL_BODY_CAP = 8_000;
/** Ignore unread mail older than this on every poll (bounded catch-up after downtime). */
export const EMAIL_LOOKBACK = "3d";

export interface EmailGoogleStatus {
  configured: boolean;
  connected: boolean;
  email?: string | null;
  needsReconsent?: boolean;
  authError?: string;
}

export interface EmailSummaryLike {
  id: string;
  threadId?: string;
  from: string;
  subject: string;
  date?: string;
  snippet: string;
}

export interface EmailMessageLike {
  id: string;
  threadId?: string;
  headers: Record<string, string>;
  text: string;
  snippet?: string;
}

export interface EmailDeps {
  googleStatus(): EmailGoogleStatus;
  gmailSend(to: string, subject: string, body: string): Promise<string>;
  gmailSearch(q: string, max?: number): Promise<EmailSummaryLike[]>;
  gmailRead?(id: string): Promise<EmailMessageLike>;
}

async function defaultDeps(): Promise<EmailDeps> {
  const g = await import("../../integrations/google");
  return {
    googleStatus: () => g.googleStatus(),
    gmailSend: (to, subject, body) => g.gmailSend(to, subject, body),
    gmailSearch: (q, max) => g.gmailSearch(q, max),
    gmailRead: (id) => g.gmailRead(id),
  };
}

export const emailRequirements: ConnectorRequirement[] = [
  {
    key: "google",
    label: "Google account (Gmail)",
    kind: "oauth",
    help: "Connect Google under Settings → Google. JARVIS sends from, and reads instructions sent to, the connected mailbox.",
  },
  {
    key: EMAIL_ALLOWLIST_KEY,
    label: "Allowed senders",
    kind: "setting",
    optional: true,
    help: "Addresses JARVIS may take instructions from and reply to (comma-separated). Leave empty to use e-mail for outbound notifications only.",
    placeholder: "you@example.com, partner@example.com",
  },
];

export function maskEmail(addr: string): string {
  const [user = "", domain = ""] = String(addr).split("@");
  return domain ? `${user.slice(0, 1)}•••@${domain}` : "•••";
}

/** Gmail query for unread mail from the allowlisted senders. Exported for tests. */
export function inboundQuery(allow: readonly string[]): string {
  const senders = allow.map((a) => a.trim().toLowerCase()).filter(isEmailAddress);
  if (!senders.length) return "";
  return `is:unread newer_than:${EMAIL_LOOKBACK} from:(${senders.join(" OR ")})`;
}

/** Turn a Gmail message into the agent's InboundMessage. Exported for tests. */
export function toInbound(summary: EmailSummaryLike, full: EmailMessageLike | null): InboundMessage {
  const { address, name } = parseAddress(summary.from);
  const subject = (full?.headers?.subject ?? summary.subject ?? "").trim();
  let body = (full?.text ?? "").trim() || (full?.snippet ?? summary.snippet ?? "").trim();
  body = truncateText(body, EMAIL_BODY_CAP);
  const text = subject && !body.toLowerCase().startsWith(subject.toLowerCase()) ? `Subject: ${subject}\n\n${body}` : body || subject;
  return {
    channel: EMAIL_CHANNEL_ID,
    senderId: address,
    senderName: name,
    text,
    threadKey: summary.threadId,
    raw: { messageId: summary.id, threadId: summary.threadId, subject, date: summary.date },
  };
}

/**
 * Gmail's `Authentication-Results` verdict for an inbound mail. Accepted when DKIM
 * passes for the sender's domain (or its parent), or SPF passes for that domain
 * with DMARC not failing. Without headers (read failed / unavailable) → false,
 * so a spoofed From can never issue instructions or approvals. Exported for tests.
 */
export function isAuthenticated(full: EmailMessageLike | null, address: string): boolean {
  const ar = full?.headers?.["authentication-results"] ?? full?.headers?.["arc-authentication-results"];
  if (!ar) return false;
  const domain = address.split("@")[1]?.toLowerCase() ?? "";
  if (!domain) return false;
  const h = ar.toLowerCase();
  const sameOrg = (d: string) => d === domain || domain.endsWith(`.${d}`) || d.endsWith(`.${domain}`);
  const dkim = [...h.matchAll(/dkim=pass[^;]*?header\.(?:i|d)=@?([a-z0-9.-]+)/g)].some((m) => sameOrg(m[1]!));
  if (dkim) return true;
  const spf = [...h.matchAll(/spf=pass[^;]*?(?:envelope-from|smtp\.mailfrom)=["']?(?:[^;"'\s@]*@)?([a-z0-9.-]+)/g)].some((m) => sameOrg(m[1]!));
  return spf && !/dmarc=fail/.test(h);
}

function replySubject(msg: OutboundMessage): string {
  const raw = msg.replyTo?.channel === EMAIL_CHANNEL_ID ? (msg.replyTo.raw as { subject?: unknown } | undefined) : undefined;
  const prev = typeof raw?.subject === "string" ? raw.subject.trim() : "";
  if (prev) return /^re:/i.test(prev) ? prev : `Re: ${prev}`;
  return subjectFor(msg.text ?? "");
}

export class EmailChannel implements Channel {
  readonly id = EMAIL_CHANNEL_ID;
  readonly name = "Email (Gmail)";
  readonly capabilities: ChannelCapabilities = { markdown: "light", maxLength: 20_000, images: false, inbound: true };
  readonly requirements = emailRequirements;
  private ctx: ConnectorContext | null = null;
  private onInbound: ((m: InboundMessage) => void) | null = null;
  private stopTimer: (() => void) | null = null;
  private polling = false;
  private deps: Promise<EmailDeps>;

  constructor(deps?: EmailDeps, private readonly pollMs = EMAIL_POLL_MS) {
    this.deps = deps ? Promise.resolve(deps) : defaultDeps();
  }

  private requireCtx(): ConnectorContext {
    if (!this.ctx) throw new Error("email channel has not been started (start() stores the context needed to send).");
    return this.ctx;
  }

  private allow(ctx: ConnectorContext): string[] {
    return getAllowlist(ctx, this.id).map((a) => a.trim().toLowerCase()).filter(Boolean);
  }

  async status(ctx: ConnectorContext): Promise<ConnectorStatus> {
    let s: EmailGoogleStatus;
    try {
      s = (await this.deps).googleStatus();
    } catch (e) {
      return { state: "error", detail: `Google status unavailable: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (!s.configured) return { state: "needs_setup", detail: "Google OAuth client is not configured — add it under Settings → Google.", missing: ["google"] };
    if (!s.connected) return { state: "needs_setup", detail: "Google is not connected — connect it under Settings → Google.", missing: ["google"] };
    if (s.authError) return { state: "needs_setup", detail: "Google access expired or was revoked — reconnect under Settings → Google.", missing: ["google"] };
    if (s.needsReconsent) return { state: "needs_setup", detail: "Google needs re-consent to grant the Gmail send scope — reconnect under Settings → Google.", missing: ["google"] };
    const allow = this.allow(ctx);
    const who = s.email ? `Connected as ${s.email}` : "Connected";
    const inbound = allow.length ? `${allow.length} allowed sender${allow.length === 1 ? "" : "s"}; ${this.stopTimer ? "polling every 2 min" : "not polling yet"}` : "no allowed senders — add one to receive instructions by e-mail";
    return { state: "ready", detail: `${who}; ${inbound}.` };
  }

  async start(ctx: ConnectorContext, onInbound: (m: InboundMessage) => void): Promise<void> {
    this.ctx = ctx;
    this.onInbound = onInbound;
    this.stopTimer?.();
    // First ever start: remember what is already unread so old mail is not replayed to the agent.
    const primed = ctx.getSetting<unknown>(EMAIL_SEEN_KEY, null);
    if (primed === null) {
      try {
        await this.pollOnce(true);
      } catch (e) {
        ctx.log("warn", "email prime poll failed", { error: e instanceof Error ? e.message : String(e) });
      }
    }
    this.stopTimer = ctx.setInterval(() => void this.pollOnce(false), this.pollMs);
  }

  stop(): void {
    this.stopTimer?.();
    this.stopTimer = null;
    this.onInbound = null;
  }

  /** One poll. Returns the number of messages handed to the agent (0 when priming). Never throws. */
  async pollOnce(prime = false): Promise<number> {
    const ctx = this.ctx;
    if (!ctx || this.polling) return 0;
    this.polling = true;
    try {
      const deps = await this.deps;
      if (!deps.googleStatus().connected) return 0;
      const allow = this.allow(ctx);
      const q = inboundQuery(allow);
      if (!q) {
        if (prime) ctx.setSetting(EMAIL_SEEN_KEY, rememberSeen(ctx.getSetting<unknown>(EMAIL_SEEN_KEY, []), []));
        return 0;
      }
      const rows = await deps.gmailSearch(q, EMAIL_SEARCH_MAX);
      const stored = ctx.getSetting<unknown>(EMAIL_SEEN_KEY, null);
      // No seen list yet (first start, or the prime poll failed): this poll IS the
      // prime — remember everything, hand nothing to the agent. Otherwise every old
      // unread mail would be replayed as a fresh instruction.
      if (stored === null) prime = true;
      const seen = stored ?? [];
      const fresh = unseen(seen, rows.map((r) => r.id));
      if (prime || !fresh.length) {
        ctx.setSetting(EMAIL_SEEN_KEY, rememberSeen(seen, fresh));
        if (prime && fresh.length) ctx.log("info", "email inbound primed", { skipped: fresh.length });
        return 0;
      }
      // Remember first so a crash in the handler never replays the same mail forever.
      ctx.setSetting(EMAIL_SEEN_KEY, rememberSeen(seen, fresh));
      let handled = 0;
      for (const id of fresh) {
        const row = rows.find((r) => r.id === id);
        if (!row) continue;
        const { address } = parseAddress(row.from);
        if (!allow.includes(address)) {
          ctx.log("debug", "email from non-allowlisted address ignored", { from: maskEmail(address) });
          continue;
        }
        let full: EmailMessageLike | null = null;
        if (deps.gmailRead) {
          try {
            full = await deps.gmailRead(id);
          } catch (e) {
            ctx.log("warn", "gmail read failed", { error: e instanceof Error ? e.message : String(e) });
          }
        }
        // From is trivially forgeable: only act on mail Gmail authenticated for that sender.
        if (!isAuthenticated(full, address)) {
          ctx.log("warn", "email from allowlisted address failed sender authentication; ignored", { from: maskEmail(address), messageId: id });
          continue;
        }
        const inbound = toInbound(row, full);
        if (!inbound.text.trim()) continue;
        try {
          this.onInbound?.(inbound);
          handled++;
        } catch (e) {
          ctx.log("error", "email inbound handler threw", { error: e instanceof Error ? e.message : String(e) });
        }
      }
      if (handled) ctx.log("info", "email inbound handled", { count: handled });
      return handled;
    } catch (e) {
      ctx.log("warn", "email poll failed", { error: e instanceof Error ? e.message : String(e) });
      return 0;
    } finally {
      this.polling = false;
    }
  }

  /** The inbound we reply to when its sender is allowed, else the owner's own mailbox, else the first allowed address. */
  private resolveTarget(ctx: ConnectorContext, target: string | undefined, msg: OutboundMessage, ownerEmail: string | null | undefined): string {
    const allow = this.allow(ctx);
    const owner = ownerEmail ? ownerEmail.trim().toLowerCase() : "";
    const replySender = msg.replyTo?.channel === this.id ? String(msg.replyTo.senderId).trim().toLowerCase() : "";
    if (target === undefined || target === "") {
      // A notification with no explicit recipient is for the owner, not for whoever was allowlisted first.
      const t = (replySender && allow.includes(replySender) ? replySender : "") || owner || allow[0];
      if (!t) throw new Error("No e-mail recipient available: add an allowed sender or connect Google.");
      return t;
    }
    const t = String(target).trim().toLowerCase();
    if (!isEmailAddress(t)) throw new Error(`"${target}" is not an e-mail address.`);
    if (allow.includes(t) || (owner && t === owner) || (replySender && t === replySender && allow.includes(replySender))) return t;
    throw new Error("email: recipient is not on the allowlist; only allowed senders (or your own mailbox) can be e-mailed.");
  }

  async send(target: string | undefined, msg: OutboundMessage): Promise<void> {
    const ctx = this.requireCtx();
    const deps = await this.deps;
    const s = deps.googleStatus();
    if (!s.connected) throw new Error("Google is not connected — connect it under Settings → Google to send e-mail.");
    const to = this.resolveTarget(ctx, target, msg, s.email);
    const body = plainText(msg.text ?? "");
    if (!body.trim()) return;
    const subject = replySubject(msg);
    const extra = msg.images?.length ? `\n\n[${msg.images.length} image${msg.images.length === 1 ? "" : "s"} omitted — view in the Control Center]` : "";
    const id = await deps.gmailSend(to, subject, body + extra);
    ctx.log("debug", "email sent", { to: maskEmail(to), chars: body.length, id });
  }

  allowlist(): string[] {
    return this.ctx ? this.allow(this.ctx) : [];
  }
}
