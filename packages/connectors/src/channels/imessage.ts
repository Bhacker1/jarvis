// imessage Channel — outbound via AppleScript (Messages.app); inbound by polling a
// temp copy of ~/Library/Messages/chat.db every 10 s (needs Full Disk Access).
// Pairing: an unknown handle gets a code back over iMessage.
import { Database } from "bun:sqlite";
import type { Channel, ChannelCapabilities, ConnectorContext, ConnectorRequirement, ConnectorStatus, InboundMessage } from "@jarvis/core";
import { buildInboundSql, CHAT_DB_PATH, chatDbAccess, chatDbSignature, MAX_ROWID_SQL, rowToInbound, snapshotChatDb, type InboundRow } from "../_util/comms-chatdb";
import { maskId, plainify } from "../_util/comms-common";
import { appInstalled, asString, runOsa } from "../_util/sys-osa";
import { ChannelBase } from "./_base";
import { getAllowlist, isAllowed, ownerRequirement, requestPairing } from "./pairing";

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

/** AppleScript that sends via iMessage and falls back to SMS relay. */
export function buildIMessageSendScript(to: string, text: string): string {
  return `tell application "Messages"
  try
    set theService to first service whose service type = iMessage
    set theBuddy to participant ${asString(to)} of theService
    send ${asString(text)} to theBuddy
    return "iMessage"
  on error errMsg number errNum
    try
      set theService to first service whose service type = SMS
      set theBuddy to participant ${asString(to)} of theService
      send ${asString(text)} to theBuddy
      return "SMS"
    on error errMsg2 number errNum2
      error "iMessage: " & errMsg & " / SMS: " & errMsg2 number errNum
    end try
  end try
end tell`;
}

/** Validate a handle (phone or Apple-ID email) and normalise the phone form. */
export function normalizeHandle(h: string): string {
  const s = String(h ?? "").trim();
  if (s.includes("@")) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw new Error(`"${h}" is not a valid email handle.`);
    return s.toLowerCase();
  }
  const num = s.replace(/[\s().-]/g, "");
  if (!/^\+?\d{7,15}$/.test(num)) throw new Error(`"${h}" is not a phone number or email handle.`);
  return num.startsWith("+") ? num : /^\d{10}$/.test(num) ? `+1${num}` : `+${num}`;
}

async function defaultSend(handle: string, text: string): Promise<string> {
  const r = await runOsa(buildIMessageSendScript(handle, text), { app: "Messages", timeoutMs: 30_000 });
  if (!r.ok) throw new Error(r.error ?? "Messages.app refused to send");
  return r.output;
}

export class IMessageChannel extends ChannelBase implements Channel {
  readonly name = "iMessage";
  readonly capabilities: ChannelCapabilities = { markdown: "none", maxLength: 10_000, images: false, inbound: true };
  readonly requirements = imessageRequirements;
  private stopPoll: (() => void) | null = null;
  private busy = false;
  private lastSignature = "";
  private dbPath = CHAT_DB_PATH;
  private readonly sendImpl: (handle: string, text: string) => Promise<string>;

  /** `dbPath` and `send` are injectable for tests (default: real chat.db + Messages.app). */
  constructor(opts: { dbPath?: string; send?: (handle: string, text: string) => Promise<string> } = {}) {
    super("imessage");
    if (opts.dbPath) this.dbPath = opts.dbPath;
    this.sendImpl = opts.send ?? defaultSend;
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

  /** One polling tick. Exposed for tests (uses the configured dbPath). */
  async poll(): Promise<InboundMessage[]> {
    const ctx = this.ctx;
    if (!ctx || this.busy) return [];
    const sig = chatDbSignature(this.dbPath);
    if (sig === this.lastSignature) return [];
    this.busy = true;
    const delivered: InboundMessage[] = [];
    try {
      const last = ctx.getSetting<number>(IMESSAGE_LAST_ROWID_KEY, 0) ?? 0;
      const rows = this.withSnapshot((db) => db.query(buildInboundSql(last, 50)).all() as InboundRow[]);
      this.lastSignature = sig;
      if (!rows.length) return [];
      ctx.setSetting(IMESSAGE_LAST_ROWID_KEY, Math.max(last, ...rows.map((r) => Number(r.rowid))));
      for (const row of rows) {
        const inbound = rowToInbound(row, this.id);
        if (!inbound) continue;
        if (isAllowed(ctx, this.id, inbound.senderId)) {
          delivered.push(inbound);
          this.dispatch(inbound);
          continue;
        }
        const isGroup = Boolean((inbound.raw as { isGroup?: boolean } | undefined)?.isGroup);
        if (isGroup) continue; // never pair from group chats
        // SAFETY: iMessage senders are real people texting the owner, not bot users.
        // NEVER auto-reply to an unknown sender (a pairing text to a friend/customer
        // would be alarming). Record the pairing request so the owner can confirm it
        // in Connectors → Channels; the code is shown there, not sent back.
        requestPairing(ctx, this.id, inbound.senderId, { name: inbound.senderName });
      }
      return delivered;
    } catch (e) {
      this.logError("poll failed", e);
      return delivered;
    } finally {
      this.busy = false;
    }
  }

  private sendRaw(handle: string, text: string): Promise<string> {
    return this.sendImpl(handle, text);
  }

  async send(target: string | undefined, msg: Parameters<Channel["send"]>[1]): Promise<void> {
    const ctx = this.requireCtx();
    if (!IS_MAC) throw new Error("iMessage sending is macOS only.");
    const handle = normalizeHandle(this.resolveTarget(target, msg));
    const text = plainify(msg.text);
    const parts = text.length > this.capabilities.maxLength ? [text.slice(0, this.capabilities.maxLength - 1) + "…"] : [text];
    for (const p of parts) if (p) await this.sendRaw(handle, p);
    if (msg.images?.length) ctx.log("warn", "imessage: image attachments are not supported via AppleScript; sent text only");
    ctx.log("debug", "imessage sent", { to: maskId(handle), chars: text.length });
  }
}

