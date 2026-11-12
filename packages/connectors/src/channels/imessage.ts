// imessage Channel — outbound via AppleScript (Messages.app); inbound by polling a
// temp copy of ~/Library/Messages/chat.db every 10 s (needs Full Disk Access).
// Pairing: never from inbound texts. Non-allowlisted senders are contacts, answered (or
// ignored) by the daemon's ProxyResponder through the raw hook; a handle only becomes
// paired through an explicit owner action (Connectors → Channels → allowlist).
import { Database } from "bun:sqlite";
import type { Channel, ChannelCapabilities, ConnectorContext, ConnectorRequirement, ConnectorStatus, InboundMessage } from "@jarvis/core";
import { buildInboundSql, CHAT_DB_PATH, chatDbAccess, chatDbColumns, chatDbSignature, inboundKind, MAX_ROWID_SQL, rowToInbound, snapshotChatDb, snapshotReader, type IMessageRaw, type InboundRow } from "../_util/comms-chatdb";
import { maskId, plainify } from "../_util/comms-common";
import { isChatGuid, normalizeHandle } from "../_util/imessage-handle";
import { sendIMessage, type IMessageServicePref, type SendIMessageResult } from "../_util/imessage-send";
import { appInstalled } from "../_util/sys-osa";
import { ChannelBase } from "./_base";
import { getAllowlist, getNames, isAllowed, ownerRequirement, sameSender } from "./pairing";

export const IMESSAGE_POLL_MS = 10_000;
export const IMESSAGE_LAST_ROWID_KEY = "channels.imessage.lastRowId";
/** Opt-in: inbound polling of chat.db is OFF until the owner enables it. */
export const IMESSAGE_INBOUND_KEY = "channels.imessage.inbound";
const IS_MAC = process.platform === "darwin";

export const imessageRequirements: ConnectorRequirement[] = [
  { key: "permission.automation.messages", label: "Automation access to Messages", kind: "permission", optional: true, help: "macOS prompts the first time JARVIS sends through Messages. If declined: System Settings → Privacy & Security → Automation." },
  { key: "permission.full_disk_access", label: "Full Disk Access (to receive messages)", kind: "permission", optional: true, help: "Inbound needs Full Disk Access for the process running the JARVIS daemon: System Settings → Privacy & Security → Full Disk Access. Sending works without it." },
  { key: "channels.imessage.inbound", label: "Receive iMessages (opt-in)", kind: "setting", optional: true, placeholder: "true", help: "Set to true to let JARVIS read NEW incoming iMessages from paired handles. Unknown senders are never replied to; pair your own number/Apple ID in Channels first." },
  ownerRequirement("imessage", "Your own number / Apple ID (default recipient)", "+15551234567"),
];

// Handle normalisation and the AppleScript builder live in the shared _util
// modules (one sender for the channel and the send_imessage tool).
export { normalizeHandle } from "../_util/imessage-handle";
export { buildIMessageSendScript } from "../_util/imessage-send";

/** Send function the channel uses (default: the shared sendIMessage against this channel's chat.db). */
export type IMessageSendFn = (target: string, text: string, opts: { chatGuid?: string; service?: IMessageServicePref }) => Promise<SendIMessageResult>;

/**
 * Called for EVERY new chat.db row that is a real message (incoming from anyone,
 * allowlisted or not, groups included, plus the owner's own from-me rows, flagged
 * raw.isFromMe), BEFORE allowlist filtering. If it throws, the row is retried on
 * the next poll (up to IMESSAGE_HOOK_MAX_ATTEMPTS times).
 */
export type IMessageRawInboundHook = (m: InboundMessage & { raw: IMessageRaw }) => void | Promise<void>;

/** Persistent "already handled" set keyed by chat.db ROWID (the daemon backs it with imessage_seen). */
export interface IMessageSeenStore {
  has(rowid: number): boolean;
  add(rowid: number): void;
}

export interface IMessageChannelOptions {
  dbPath?: string;
  send?: IMessageSendFn;
  onRawInbound?: IMessageRawInboundHook;
  seen?: IMessageSeenStore;
}

export const IMESSAGE_POLL_BATCH = 50;
export const IMESSAGE_HOOK_MAX_ATTEMPTS = 3;

/** Bounded in-memory seen set (default when the host supplies none). */
export function memorySeenStore(max = 5000): IMessageSeenStore {
  const set = new Set<number>();
  return {
    has: (r) => set.has(r),
    add: (r) => {
      set.add(r);
      if (set.size > max) set.delete(set.values().next().value as number);
    },
  };
}

export class IMessageChannel extends ChannelBase implements Channel {
  readonly name = "iMessage";
  readonly capabilities: ChannelCapabilities = { markdown: "none", maxLength: 10_000, images: false, inbound: true };
  readonly requirements = imessageRequirements;
  private stopPoll: (() => void) | null = null;
  private busy = false;
  private lastSignature = "";
  private dbPath = CHAT_DB_PATH;
  private readonly sendImpl: IMessageSendFn;
  private readonly customSend: boolean;
  private rawHook: IMessageRawInboundHook | null;
  private seen: IMessageSeenStore;
  private hookFailures = new Map<number, number>();
  /** Result of the most recent send (diagnostics / UI). */
  lastSend: SendIMessageResult | null = null;

  /** `dbPath`, `send`, `onRawInbound` and `seen` are injectable (default: real chat.db + Messages.app, in-memory seen set). */
  constructor(opts: IMessageChannelOptions = {}) {
    super("imessage");
    if (opts.dbPath) this.dbPath = opts.dbPath;
    this.customSend = Boolean(opts.send);
    this.sendImpl = opts.send ?? ((target, text, o) => sendIMessage(target, text, { ...o, readDb: snapshotReader(this.dbPath) }));
    this.rawHook = opts.onRawInbound ?? null;
    this.seen = opts.seen ?? memorySeenStore();
  }

  /** Install / clear the raw inbound hook (the daemon's policy engine). */
  setRawInboundHook(fn: IMessageRawInboundHook | null): void {
    this.rawHook = fn;
  }

  /** Replace the seen store (the daemon passes one backed by imessage_seen). */
  setSeenStore(store: IMessageSeenStore): void {
    this.seen = store;
  }

  status(ctx: ConnectorContext): ConnectorStatus {
    if (!IS_MAC) return { state: "unavailable", detail: `iMessage is macOS only (running on ${process.platform}).` };
    if (!appInstalled("Messages")) return { state: "unavailable", detail: "Messages.app not found." };
    const access = chatDbAccess(this.dbPath);
    const allow = getAllowlist(ctx, this.id);
    const paired = `${allow.length} paired handle(s)${allow.length ? "" : " — add your own number/Apple ID under Connectors → Channels (unknown senders are never replied to)"}`;
    const inboundOn = ctx.getSetting<boolean>(IMESSAGE_INBOUND_KEY, false) ?? false;
    if (!access.ok) {
      // Sending needs only Messages.app, so the channel is usable (send-only) without
      // Full Disk Access; the missing permission is only a blocker once inbound is opted in.
      return {
        state: inboundOn && access.fullDiskAccess ? "error" : "ready",
        detail: `Sending ready (Automation prompt on first use). Inbound ${inboundOn ? "requested but " : ""}unavailable — Full Disk Access ${access.fullDiskAccess ? "granted but chat.db unreadable" : "NOT granted"}: ${access.reason} ${paired}.`,
        missing: inboundOn && !access.fullDiskAccess ? ["permission.full_disk_access"] : undefined,
      };
    }
    return { state: "ready", detail: `Sending ready; inbound ${inboundOn ? `ON (Full Disk Access granted, polling ${this.stopPoll ? "active" : "not started"})` : "OFF (opt-in: set channels.imessage.inbound = true; needs Full Disk Access)"}; ${paired}.` };
  }

  async start(ctx: ConnectorContext, onInbound: (m: InboundMessage) => void): Promise<void> {
    this.ctx = ctx;
    this.onInbound = onInbound;
    if (this.stopPoll) return;
    if (!IS_MAC) {
      ctx.log("warn", "imessage channel: not macOS; not starting");
      return;
    }
    if (!ctx.getSetting<boolean>(IMESSAGE_INBOUND_KEY, false)) {
      ctx.log("info", "imessage channel: inbound polling is off (enable `channels.imessage.inbound` in Connectors → Channels); sending still works");
      return;
    }
    const access = chatDbAccess(this.dbPath);
    if (!access.ok) {
      ctx.log("warn", `imessage channel: inbound disabled — ${access.reason}`);
      return; // sending still works via send()
    }
    try {
      // Establish the high-water mark so history is never replayed.
      if (ctx.getSetting<number | null>(IMESSAGE_LAST_ROWID_KEY, null) === null) {
        const max = this.withSnapshot((db) => (db.query(MAX_ROWID_SQL).get() as { max_rowid: number } | null)?.max_rowid ?? 0);
        ctx.setSetting(IMESSAGE_LAST_ROWID_KEY, max);
        ctx.log("info", "imessage channel: watching for new messages", { fromRowId: max });
      }
      this.stopPoll = ctx.setInterval(() => void this.poll(), IMESSAGE_POLL_MS);
    } catch (e) {
      this.logError("failed to start polling", e);
    }
  }

  stop(): void {
    this.stopPoll?.();
    this.stopPoll = null;
  }

  private withSnapshot<T>(fn: (db: Database) => T): T {
    const snap = snapshotChatDb(this.dbPath);
    let db: Database | null = null;
    try {
      // Our own temp copy: open read/write so SQLite can apply the copied WAL.
      db = new Database(snap.copyPath);
      return fn(db);
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
      snap.cleanup();
    }
  }

  /**
   * One polling tick. Exposed for tests (uses the configured dbPath).
   *
   * Delivery is at-least-once with ROWID dedupe: each row is handled (raw hook,
   * then allowlisted dispatch / pairing), THEN marked seen, THEN the high-water
   * mark is persisted. A crash mid-row re-reads that row next time; the seen
   * store stops a row that was fully handled from being delivered twice.
   */
  async poll(): Promise<InboundMessage[]> {
    const ctx = this.ctx;
    if (!ctx || this.busy) return [];
    const sig = chatDbSignature(this.dbPath);
    if (sig === this.lastSignature) return [];
    this.busy = true;
    const delivered: InboundMessage[] = [];
    try {
      let mark = ctx.getSetting<number>(IMESSAGE_LAST_ROWID_KEY, 0) ?? 0;
      const rows = this.withSnapshot((db) => db.query(buildInboundSql(mark, IMESSAGE_POLL_BATCH, chatDbColumns(db))).all() as InboundRow[]);
      let complete = true;
      for (const row of rows) {
        const rowid = Number(row.rowid);
        if (rowid <= mark) continue; // same message joined to two chats
        if (!this.seen.has(rowid)) {
          const handled = await this.handleRow(ctx, row, delivered);
          if (!handled) {
            complete = false;
            break; // keep the mark here; retry this row next poll
          }
          this.seen.add(rowid);
        }
        mark = rowid;
        ctx.setSetting(IMESSAGE_LAST_ROWID_KEY, mark);
      }
      if (complete && rows.length < IMESSAGE_POLL_BATCH) this.lastSignature = sig;
      return delivered;
    } catch (e) {
      this.logError("poll failed", e);
      return delivered;
    } finally {
      this.busy = false;
    }
  }

  /** Handle one row. Returns false when it must be retried (raw hook threw). */
  private async handleRow(ctx: ConnectorContext, row: InboundRow, delivered: InboundMessage[]): Promise<boolean> {
    const kind = inboundKind(row);
    if (kind === "tapback" || kind === "associated" || kind === "system" || kind === "unsend") {
      ctx.log("debug", "imessage: ignoring non-message row", { rowid: Number(row.rowid), kind });
      return true;
    }
    const inbound = rowToInbound(row, this.id) as (InboundMessage & { raw: IMessageRaw }) | null;
    if (!inbound) return true;
    if (!inbound.senderName && inbound.raw.handleNorm) {
      const names = getNames(ctx, this.id);
      const k = Object.keys(names).find((n) => sameSender(this.id, n, inbound.raw.handleNorm));
      if (k) inbound.senderName = names[k];
    }
    if (this.rawHook) {
      try {
        await this.rawHook(inbound);
        this.hookFailures.delete(inbound.raw.rowid);
      } catch (e) {
        const n = (this.hookFailures.get(inbound.raw.rowid) ?? 0) + 1;
        this.hookFailures.set(inbound.raw.rowid, n);
        this.logError(`raw inbound hook failed for row ${inbound.raw.rowid} (attempt ${n}/${IMESSAGE_HOOK_MAX_ATTEMPTS})`, e);
        if (n < IMESSAGE_HOOK_MAX_ATTEMPTS) return false;
        this.hookFailures.delete(inbound.raw.rowid); // give up on the hook; still dispatch below
      }
    }
    if (kind === "from_me") return true; // the owner's own messages never reach the agent
    if (isAllowed(ctx, this.id, inbound.senderId)) {
      delivered.push(inbound);
      this.dispatch(inbound);
      return true;
    }
    // Everyone else is a contact, not a would-be commander: the raw hook above (the
    // daemon's ProxyResponder) already handled the text. No pairing request, no code,
    // no `channel.pairing_requested` event — friends and family text constantly, and a
    // pairing prompt for each would only be noise (and wake the Pulse). Pairing an
    // iMessage handle is an explicit owner action in Connectors → Channels.
    return true;
  }

  /**
   * Where a message goes. Replies to a GROUP message go to that conversation's
   * chat GUID, never to the sender's 1:1 thread. Everything else resolves through
   * the allowlist (a chat GUID on the allowlist is sent to as a conversation).
   */
  resolveDestination(target: string | undefined, msg: Parameters<Channel["send"]>[1]): { handle?: string; chatGuid?: string } {
    const ctx = this.requireCtx();
    const reply = msg.replyTo?.channel === this.id ? msg.replyTo : undefined;
    const raw = reply?.raw as Partial<IMessageRaw> | undefined;
    if (reply && raw?.isGroup) {
      const guid = raw.chatGuid || "";
      const t = target === undefined ? "" : String(target);
      const aimsAtThread = t === "" || t === guid || t === reply.threadKey || sameSender(this.id, t, reply.senderId);
      if (aimsAtThread) {
        if (!isChatGuid(guid)) throw new Error("imessage: cannot reply to this group: its chat GUID is unknown (refusing to fall back to the sender's 1:1 thread).");
        if (!isAllowed(ctx, this.id, reply.senderId) && !isAllowed(ctx, this.id, guid)) throw new Error(`${this.id}: target is not on the allowlist; only paired recipients can be messaged.`);
        return { chatGuid: guid };
      }
    }
    const t = this.resolveTarget(target, msg);
    if (isChatGuid(t)) return { chatGuid: t };
    return { handle: normalizeHandle(t) };
  }

  async send(target: string | undefined, msg: Parameters<Channel["send"]>[1]): Promise<void> {
    const ctx = this.requireCtx();
    if (!IS_MAC && !this.customSend) throw new Error("iMessage sending is macOS only.");
    const dest = this.resolveDestination(target, msg);
    const text = plainify(msg.text);
    const parts = text.length > this.capabilities.maxLength ? [text.slice(0, this.capabilities.maxLength - 1) + "…"] : [text];
    for (const p of parts) {
      if (!p) continue;
      const res = await this.sendImpl(dest.chatGuid ?? dest.handle!, p, dest.chatGuid ? { chatGuid: dest.chatGuid } : { service: "auto" });
      this.lastSend = res;
      if (!res.ok) throw new Error(`iMessage send failed: ${res.error ?? "unknown error"}`);
    }
    if (msg.images?.length) ctx.log("warn", "imessage: image attachments are not supported via AppleScript; sent text only");
    ctx.log("debug", "imessage sent", { to: maskId(dest.chatGuid ?? dest.handle!), chars: text.length, status: this.lastSend?.status, service: this.lastSend?.service });
  }
}
