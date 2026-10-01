// messages connector — send iMessage/SMS via Messages.app; read recent via chat.db copy.
import { z } from "zod/v4";
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Connector, ConnectorStatus, SelfTestResult } from "@jarvis/core";
import { runCmd, which } from "../../_util/sys-exec";
import { buildRecentMessagesSql, normaliseMessageRow, renderMessages, type MessageRow } from "../../_util/sys-messages-db";
import { asString, runOsa } from "../../_util/sys-osa";
import { appleAppStatus, automationRequirement, IS_MAC } from "../../_util/sys-apple";
import { defineTool, errorResult, jsonResult, textResult } from "../../_util/sys-result";

const CHAT_DB = join(homedir(), "Library", "Messages", "chat.db");

const SendInput = z.object({
  to: z.string().min(3).describe("Recipient phone number in E.164 (+15551234567) or the email address of their Apple ID. Use contacts_search to look it up by name first."),
  text: z.string().min(1).max(10_000).describe("Message body (plain text)."),
  service: z.enum(["auto", "iMessage", "SMS"]).default("auto").describe("auto picks iMessage when the recipient has it, else SMS (requires iPhone text-message forwarding)."),
});

const ReadInput = z.object({
  limit: z.number().int().min(1).max(200).default(30).describe("How many of the most recent messages to return (default 30)."),
  contact: z.string().optional().describe("Only messages with this phone/email/chat name (substring, case-insensitive)."),
  sinceHours: z.number().min(0.1).max(24 * 365).optional().describe("Only messages from the last N hours."),
  unreadOnly: z.boolean().default(false).describe("Only unread incoming messages."),
  format: z.enum(["text", "json"]).default("text").describe("text (default) or json records."),
});

/** Can the daemon actually open chat.db? (TCC: Full Disk Access.) */
export function chatDbReadable(path: string = CHAT_DB): { ok: boolean; reason: string } {
  if (!existsSync(path)) return { ok: false, reason: `${path} does not exist (Messages has never been used on this Mac?).` };
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const buf = new Uint8Array(16);
    readSync(fd, buf, 0, 16, 0);
    const magic = new TextDecoder().decode(buf.subarray(0, 15));
    return magic === "SQLite format 3" ? { ok: true, reason: "chat.db readable." } : { ok: false, reason: "chat.db is not a SQLite file." };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") return { ok: false, reason: "No Full Disk Access: macOS blocks reading ~/Library/Messages/chat.db. Grant Full Disk Access to the process running the JARVIS daemon (System Settings → Privacy & Security → Full Disk Access) and restart it." };
    return { ok: false, reason: `Cannot open chat.db: ${(e as Error).message}` };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Copy chat.db (+ WAL/SHM so recent rows are included) into a temp dir and query it with sqlite3 -json. */
export async function queryChatDb(sql: string, opts: { dbPath?: string; timeoutMs?: number } = {}): Promise<unknown[]> {
  const src = opts.dbPath ?? CHAT_DB;
  const dir = mkdtempSync(join(tmpdir(), "jarvis-chatdb-"));
  const dst = join(dir, "chat.db");
  try {
    copyFileSync(src, dst);
    for (const ext of ["-wal", "-shm"]) if (existsSync(src + ext)) copyFileSync(src + ext, dst + ext);
    const r = await runCmd(["sqlite3", "-json", "-readonly", dst, sql], { timeoutMs: opts.timeoutMs ?? 30_000, maxBytes: 16 * 1024 * 1024 });
    if (r.exitCode !== 0) throw new Error(`sqlite3 failed: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
    if (!r.stdout.trim()) return [];
    return JSON.parse(r.stdout) as unknown[];
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

export function buildSendScript(to: string, text: string, service: "auto" | "iMessage" | "SMS"): string {
  const svc = service === "SMS" ? `first service whose service type = SMS` : service === "iMessage" ? `first service whose service type = iMessage` : null;
  if (svc) {
    return `tell application "Messages"
  set theService to ${svc}
  set theBuddy to participant ${asString(to)} of theService
  send ${asString(text)} to theBuddy
  return "sent"
end tell`;
  }
  // auto: prefer iMessage, fall back to SMS if the participant cannot be resolved.
  return `tell application "Messages"
  try
    set theService to first service whose service type = iMessage
    set theBuddy to participant ${asString(to)} of theService
    send ${asString(text)} to theBuddy
    return "sent via iMessage"
  on error errMsg number errNum
    try
      set theService to first service whose service type = SMS
      set theBuddy to participant ${asString(to)} of theService
      send ${asString(text)} to theBuddy
      return "sent via SMS"
    on error errMsg2 number errNum2
      error "iMessage: " & errMsg & " / SMS: " & errMsg2 number errNum
    end try
  end try
end tell`;
}

export const messagesConnector: Connector = {
  id: "messages",
  name: "Messages",
  category: "apple",
  description: "Send iMessages/SMS through Messages.app and read recent conversations from the local Messages database.",
  icon: "message-circle",
  requirements: [
    automationRequirement("Messages"),
    {
      key: "permission.full_disk_access",
      label: "Full Disk Access (to read messages)",
      kind: "permission",
      optional: true,
      help: "Reading messages needs Full Disk Access for the process running the JARVIS daemon: System Settings → Privacy & Security → Full Disk Access. Sending works without it.",
    },
  ],
  guidance:
    "send_imessage leaves the machine and always asks for approval; quote the exact text and recipient when asking. Recipients must be a phone number or Apple-ID email — use contacts_search to resolve names. read_recent_messages reads a snapshot of chat.db (no Automation prompt); some messages have no plain text and show as [attachment].",
  status(): ConnectorStatus {
    const base = appleAppStatus("Messages");
    if (base.state !== "ready") return base;
    const db = chatDbReadable();
    const sqlite = which("sqlite3");
    const parts = ["Sending ready (Automation prompt on first use)."];
    const missing: string[] = [];
    if (!sqlite) {
      parts.push("Reading unavailable: sqlite3 binary missing.");
      missing.push("binary:sqlite3");
    } else if (!db.ok) {
      parts.push(`Reading unavailable: ${db.reason}`);
      missing.push("permission.full_disk_access");
    } else parts.push("Reading ready (chat.db readable).");
    return { state: "ready", detail: parts.join(" "), missing: missing.length ? missing : undefined };
  },
  tools: () => [
    defineTool({
      name: "send_imessage",
      description: "Send a text message via Messages.app to a phone number (E.164) or Apple-ID email. Uses iMessage when available, else SMS relay through the user's iPhone. Leaves the machine — requires approval. Returns which service delivered it.",
      inputSchema: SendInput,
      risk: "send",
      async run(ctx, input) {
        const to = input.to.trim();
        if (!/^(\+?[\d\s().-]{7,20}|[^\s@]+@[^\s@]+\.[^\s@]+)$/.test(to)) return errorResult(`"${to}" is not a phone number or email address. Resolve the contact first with contacts_search.`);
        const normalised = to.includes("@") ? to : to.replace(/[\s().-]/g, "");
        ctx.log("info", "send_imessage", { to: normalised.replace(/.(?=.{4})/g, "•"), chars: input.text.length });
        const r = await runOsa(buildSendScript(normalised, input.text, input.service), { app: "Messages", timeoutMs: 30_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Could not send to ${normalised}: ${r.error}`);
        return textResult(`Message to ${normalised} ${r.output || "sent"}.`, `iMessage → ${normalised}`);
      },
    }),
    defineTool({
      name: "read_recent_messages",
      description: "Read the most recent iMessages/SMS (incoming and outgoing) from the local Messages database, optionally filtered by contact, time window or unread. Needs Full Disk Access; no Automation prompt. Returns time, sender, text (or [attachment]).",
      inputSchema: ReadInput,
      risk: "read",
      async run(ctx, input) {
        if (!which("sqlite3")) return errorResult("sqlite3 is not installed; cannot read chat.db.");
        const ok = chatDbReadable();
        if (!ok.ok) return errorResult(ok.reason);
        const rows = (await queryChatDb(buildRecentMessagesSql({ limit: input.limit, contact: input.contact, sinceHours: input.sinceHours, unreadOnly: input.unreadOnly }))) as MessageRow[];
        const msgs = rows.map(normaliseMessageRow).reverse(); // oldest → newest reads naturally
        if (input.format === "json") return jsonResult(msgs, `${msgs.length} messages`);
        const tz = ctx.getSetting<string>("user.timezone", Intl.DateTimeFormat().resolvedOptions().timeZone);
        return textResult(renderMessages(msgs, tz), `${msgs.length} messages${input.contact ? ` with ${input.contact}` : ""}`);
      },
    }),
  ],
  async selfTest(): Promise<SelfTestResult> {
    const t0 = Date.now();
    if (!IS_MAC) return { ok: false, detail: "Not macOS.", durationMs: 0 };
    const app = appleAppStatus("Messages");
    if (app.state !== "ready") return { ok: false, detail: app.detail ?? "Messages unavailable", durationMs: Date.now() - t0 };
    const db = chatDbReadable();
    if (!db.ok) return { ok: true, detail: `Messages.app present; sending possible. Reading blocked: ${db.reason}`, durationMs: Date.now() - t0 };
    try {
      const rows = (await queryChatDb("SELECT COUNT(*) AS n FROM message")) as { n: number }[];
      return { ok: true, detail: `chat.db readable: ${rows[0]?.n ?? 0} messages on record.`, durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: `chat.db readable but query failed: ${(e as Error).message}`, durationMs: Date.now() - t0 };
    }
  },
};

