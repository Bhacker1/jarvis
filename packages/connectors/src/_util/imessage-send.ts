// The ONE iMessage/SMS sender, shared by the iMessage channel and the
// send_imessage tool.
//
//   sendIMessage(target, text, opts) → { ok, service, status, chatRowId?, error? }
//
// 1. Refuses when Messages.app is not running (clear error; we never launch it).
// 2. Records chat.db's current MAX(ROWID), sends via osascript (1:1 by handle,
//    or a whole conversation by chat GUID — the only correct way to answer a group).
// 3. confirmSent() polls chat.db (up to 20 s) for the matching is_from_me = 1 row
//    and reads error / is_delivered / is_sent.
// 4. With service "auto", a failed iMessage attempt (osascript error or chat.db
//    error) is retried ONCE over SMS. Group sends are never retried.
// Without chat.db access (no Full Disk Access) the send is reported "unconfirmed".
//
// The osascript runner, the chat.db reader and the clock are injectable so all of
// this runs on Linux against a fixture database.
import { CHAT_DB_PATH, MAX_ROWID_SQL, snapshotReader, type ChatDbReader } from "./comms-chatdb";
import { handleKey, isChatGuid, normalizeHandle } from "./imessage-handle";
import { asString, runOsa, type RunOsaOptions } from "./sys-osa";

export type IMessageServicePref = "auto" | "imessage" | "sms";
export type IMessageService = "imessage" | "sms";
/** delivered: chat.db is_delivered = 1 · sent: row present, no error (SMS rarely reports delivery) ·
 *  unconfirmed: osascript succeeded but chat.db could not confirm · failed: not sent. */
export type IMessageSendStatus = "delivered" | "sent" | "unconfirmed" | "failed";

export type OsaRunner = (script: string, opts?: RunOsaOptions) => Promise<{ ok: boolean; output: string; error?: string }>;

export interface SendIMessageOptions {
  /** Default "auto": iMessage, then one SMS retry on failure. */
  service?: IMessageServicePref;
  /** Send into this existing conversation (required for group replies). `target` is then only used for logging. */
  chatGuid?: string;
  /** Injectable osascript runner (default: real osascript; macOS only). */
  runOsa?: OsaRunner;
  /** Injectable chat.db reader; `null` disables confirmation. Default: snapshot of `dbPath`. */
  readDb?: ChatDbReader | null;
  dbPath?: string;
  /** How long confirmSent waits for the sent row (default 20 000 ms). */
  confirmTimeoutMs?: number;
  /** Poll interval while confirming (default 1 000 ms). */
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
}

export interface SendIMessageResult {
  ok: boolean;
  /** Service that carried the message (null when nothing was sent). */
  service: IMessageService | null;
  status: IMessageSendStatus;
  /** chat.db ROWID of the sent row, when confirmed. */
  chatRowId?: number;
  error?: string;
  /** True when the iMessage attempt failed and SMS was tried. */
  retriedViaSms?: boolean;
  /** Normalised recipient (handle) or the chat GUID. */
  target: string;
}

/** AppleScript returning "true"/"false" without launching Messages. */
export const MESSAGES_RUNNING_SCRIPT = 'application "Messages" is running';

/** AppleScript for one send attempt: to a participant on one service, or to a chat by GUID. */
export function buildIMessageSendScript(target: string, text: string, service: IMessageService = "imessage", chatGuid?: string): string {
  if (chatGuid) {
    return `tell application "Messages"
  set theChat to chat id ${asString(chatGuid)}
  send ${asString(text)} to theChat
  return "sent"
end tell`;
  }
  const type = service === "sms" ? "SMS" : "iMessage";
  return `tell application "Messages"
  set theService to first service whose service type = ${type}
  set theBuddy to participant ${asString(target)} of theService
  send ${asString(text)} to theBuddy
  return "sent"
end tell`;
}

interface SentRow {
  rowid: number;
  error: number;
  is_delivered: number;
  is_sent: number;
  service: string;
  text: string | null;
  handle: string;
  chat_guid: string;
  chat_identifier: string;
}

/** Outgoing rows after a ROWID (with delivery state), oldest first. */
export function buildSentRowsSql(afterRowId: number): string {
  return `
SELECT m.ROWID AS rowid, COALESCE(m.error, 0) AS error, COALESCE(m.is_delivered, 0) AS is_delivered,
       COALESCE(m.is_sent, 0) AS is_sent, COALESCE(m.service, '') AS service, m.text AS text,
       COALESCE(h.id, '') AS handle, COALESCE(c.guid, '') AS chat_guid, COALESCE(c.chat_identifier, '') AS chat_identifier
FROM message m
LEFT JOIN handle h ON h.ROWID = m.handle_id
LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
LEFT JOIN chat c ON c.ROWID = cmj.chat_id
WHERE m.ROWID > ${Math.max(0, Math.floor(afterRowId))} AND m.is_from_me = 1
ORDER BY m.ROWID ASC
LIMIT 100;`.trim();
}

export interface ConfirmResult {
  status: IMessageSendStatus;
  chatRowId?: number;
  service?: IMessageService;
  /** chat.db `error` code when status = failed. */
  errorCode?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function rowService(s: string): IMessageService {
  return /sms|rcs/i.test(s) ? "sms" : "imessage";
}

/**
 * Wait for the is_from_me = 1 row of a send we just made and report its fate.
 * Matches by chat GUID (group sends) or by handle key, plus the text when chat.db
 * stored it. Returns "unconfirmed" when no row shows up before the deadline.
 */
export async function confirmSent(
  q: { target: string; text: string; afterRowId: number; chatGuid?: string },
  readDb: ChatDbReader,
  opts: { timeoutMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number; signal?: AbortSignal } = {},
): Promise<ConfirmResult> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const deadline = now() + (opts.timeoutMs ?? 20_000);
  const pollMs = opts.pollMs ?? 1000;
  const key = handleKey(q.target);
  const want = q.text.trim();
  let last: SentRow | null = null;
  for (;;) {
    const rows = (await readDb(buildSentRowsSql(q.afterRowId))) as unknown as SentRow[];
    const match = rows
      .filter((r) => (q.chatGuid ? r.chat_guid === q.chatGuid : handleKey(r.handle) === key || handleKey(r.chat_identifier) === key))
      .filter((r) => r.text === null || r.text === undefined || String(r.text).trim() === want)
      .pop();
    if (match) {
      last = match;
      const service = rowService(match.service);
      if (Number(match.error) !== 0) return { status: "failed", chatRowId: Number(match.rowid), service, errorCode: Number(match.error) };
      if (Number(match.is_delivered) === 1) return { status: "delivered", chatRowId: Number(match.rowid), service };
      // SMS relay rarely flips is_delivered; is_sent is as good as it gets.
      if (service === "sms" && Number(match.is_sent) === 1) return { status: "sent", chatRowId: Number(match.rowid), service };
    }
    if (opts.signal?.aborted || now() >= deadline) break;
    await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
  }
  if (last) return { status: "sent", chatRowId: Number(last.rowid), service: rowService(last.service) };
  return { status: "unconfirmed" };
}

async function maxRowId(readDb: ChatDbReader | null): Promise<number | null> {
  if (!readDb) return null;
  try {
    const rows = (await readDb(MAX_ROWID_SQL)) as { max_rowid: number }[];
    return Number(rows[0]?.max_rowid ?? 0);
  } catch {
    return null; // no Full Disk Access / no db: send unconfirmed
  }
}

/** Send one text. Never throws; inspect `ok` / `error`. */
export async function sendIMessage(target: string, text: string, opts: SendIMessageOptions = {}): Promise<SendIMessageResult> {
  const chatGuid = opts.chatGuid?.trim() || undefined;
  if (chatGuid && !isChatGuid(chatGuid)) return { ok: false, service: null, status: "failed", target: chatGuid, error: `"${chatGuid}" is not a Messages chat GUID.` };
  let to: string;
  if (chatGuid) to = chatGuid;
  else {
    try {
      to = normalizeHandle(target);
    } catch (e) {
      return { ok: false, service: null, status: "failed", target: String(target ?? ""), error: (e as Error).message };
    }
  }
  const body = String(text ?? "");
  if (!body.trim()) return { ok: false, service: null, status: "failed", target: to, error: "Refusing to send an empty message." };
  if (!opts.runOsa && process.platform !== "darwin") return { ok: false, service: null, status: "failed", target: to, error: `iMessage sending is macOS only (running on ${process.platform}).` };
  const osa: OsaRunner = opts.runOsa ?? ((s, o) => runOsa(s, o));
  const readDb = opts.readDb === undefined ? snapshotReader(opts.dbPath ?? CHAT_DB_PATH) : opts.readDb;

  const running = await osa(MESSAGES_RUNNING_SCRIPT, { app: "Messages", timeoutMs: 10_000, signal: opts.signal });
  if (!running.ok) return { ok: false, service: null, status: "failed", target: to, error: running.error ?? "Could not check whether Messages.app is running." };
  if (running.output.trim() !== "true") return { ok: false, service: null, status: "failed", target: to, error: "Messages.app is not running. Open Messages on the Mac (signed in to iMessage) and try again." };

  const pref = opts.service ?? "auto";
  const plan: IMessageService[] = chatGuid ? [/^SMS;/i.test(chatGuid) ? "sms" : "imessage"] : pref === "sms" ? ["sms"] : pref === "imessage" ? ["imessage"] : ["imessage", "sms"];
  const errors: string[] = [];
  for (let i = 0; i < plan.length; i++) {
    const service = plan[i]!;
    const retried = i > 0;
    const baseline = await maxRowId(readDb);
    const r = await osa(buildIMessageSendScript(to, body, service, chatGuid), { app: "Messages", timeoutMs: 30_000, signal: opts.signal });
    if (!r.ok) {
      errors.push(`${service === "sms" ? "SMS" : "iMessage"}: ${r.error ?? "Messages refused to send"}`);
      continue;
    }
    if (baseline === null || !readDb) return { ok: true, service, status: "unconfirmed", target: to, ...(retried ? { retriedViaSms: true } : {}) };
    let c: ConfirmResult;
    try {
      c = await confirmSent({ target: to, text: body, afterRowId: baseline, chatGuid }, readDb, { timeoutMs: opts.confirmTimeoutMs, pollMs: opts.pollMs, sleep: opts.sleep, now: opts.now, signal: opts.signal });
    } catch {
      c = { status: "unconfirmed" };
    }
    if (c.status === "failed") {
      errors.push(`${service === "sms" ? "SMS" : "iMessage"}: Messages reported send error ${c.errorCode} (chat.db row ${c.chatRowId})`);
      continue;
    }
    return { ok: true, service: c.service ?? service, status: c.status, target: to, ...(c.chatRowId !== undefined ? { chatRowId: c.chatRowId } : {}), ...(retried ? { retriedViaSms: true } : {}) };
  }
  return { ok: false, service: null, status: "failed", target: to, error: errors.join(" / ") || "send failed", ...(plan.length > 1 ? { retriedViaSms: true } : {}) };
}
