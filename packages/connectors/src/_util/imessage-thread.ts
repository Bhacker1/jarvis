// Read one conversation from chat.db, oldest → newest, for reply context.
//
//   readThread(handleOrChatGuid, n, opts) → ThreadMessage[]
//
// A chat GUID selects exactly that conversation (group or 1:1). A handle selects
// every ONE-TO-ONE chat with that person (their iMessage and SMS threads merge);
// group chats are never included for a handle. Group-ness comes from
// chat.style = 43, not from the chat_identifier prefix.
import { CHAT_DB_PATH, CHAT_STYLE_GROUP, snapshotReader, type ChatDbReader } from "./comms-chatdb";
import { handleKey, isChatGuid } from "./imessage-handle";
import { appleNsToDate, extractAttributedBodyText, hexToBytes, sqlQuote } from "./sys-messages-db";

export interface ThreadMessage {
  rowid: number;
  fromMe: boolean;
  text: string;
  /** ISO timestamp (null when chat.db has no date). */
  at: string | null;
  /** "me" for the owner, else the sender's handle key. */
  sender: string;
  service: string;
  chatGuid: string;
  isGroup: boolean;
}

export interface ReadThreadOptions {
  readDb?: ChatDbReader;
  dbPath?: string;
}

interface ChatRow {
  rowid: number;
  guid: string;
  chat_identifier: string;
  style: number;
}

interface ThreadRow {
  rowid: number;
  date: number | null;
  is_from_me: number;
  text: string | null;
  body_hex: string | null;
  has_attachments: number;
  service: string;
  handle: string;
  chat_guid: string;
  chat_style: number;
}

export function isGroupStyle(style: number | string | null | undefined): boolean {
  return Number(style ?? 0) === CHAT_STYLE_GROUP;
}

/** Chats that make up the thread: by GUID, or every non-group chat whose identifier is this handle. */
export async function findThreadChats(handleOrChatGuid: string, readDb: ChatDbReader): Promise<ChatRow[]> {
  const q = String(handleOrChatGuid ?? "").trim();
  if (!q) return [];
  if (isChatGuid(q)) {
    return (await readDb(`SELECT ROWID AS rowid, COALESCE(guid, '') AS guid, COALESCE(chat_identifier, '') AS chat_identifier, COALESCE(style, 0) AS style FROM chat WHERE guid = ${sqlQuote(q)}`)) as unknown as ChatRow[];
  }
  const key = handleKey(q);
  const all = (await readDb(`SELECT ROWID AS rowid, COALESCE(guid, '') AS guid, COALESCE(chat_identifier, '') AS chat_identifier, COALESCE(style, 0) AS style FROM chat`)) as unknown as ChatRow[];
  return all.filter((c) => !isGroupStyle(c.style) && handleKey(c.chat_identifier) === key);
}

/** The last `n` real messages of a conversation, oldest first. Tapbacks/system rows/unsends are skipped. */
export async function readThread(handleOrChatGuid: string, n = 20, opts: ReadThreadOptions = {}): Promise<ThreadMessage[]> {
  const readDb = opts.readDb ?? snapshotReader(opts.dbPath ?? CHAT_DB_PATH);
  const chats = await findThreadChats(handleOrChatGuid, readDb);
  if (!chats.length) return [];
  const ids = chats.map((c) => Math.floor(Number(c.rowid))).join(", ");
  const want = Math.max(1, Math.min(500, Math.floor(n)));
  // Over-fetch: unsent/empty rows are dropped below and must not eat into `n`.
  const limit = Math.min(2000, want * 3 + 10);
  const rows = (await readDb(`
SELECT m.ROWID AS rowid, m.date AS date, m.is_from_me AS is_from_me, m.text AS text, hex(m.attributedBody) AS body_hex,
       m.cache_has_attachments AS has_attachments, COALESCE(m.service, '') AS service, COALESCE(h.id, '') AS handle,
       COALESCE(c.guid, '') AS chat_guid, COALESCE(c.style, 0) AS chat_style
FROM message m
JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
JOIN chat c ON c.ROWID = cmj.chat_id
LEFT JOIN handle h ON h.ROWID = m.handle_id
WHERE cmj.chat_id IN (${ids}) AND COALESCE(m.item_type, 0) = 0 AND COALESCE(m.associated_message_type, 0) = 0
  AND (m.text IS NOT NULL OR m.attributedBody IS NOT NULL OR m.cache_has_attachments = 1)
ORDER BY m.date DESC, m.ROWID DESC
LIMIT ${limit};`.trim())) as unknown as ThreadRow[];
  const seen = new Set<number>();
  const out: ThreadMessage[] = [];
  for (const r of rows.reverse()) {
    const rowid = Number(r.rowid);
    if (seen.has(rowid)) continue;
    seen.add(rowid);
    let text = (r.text ?? "").trim();
    if (!text && r.body_hex) text = extractAttributedBodyText(hexToBytes(r.body_hex)) ?? "";
    if (!text) {
      if (Number(r.has_attachments) !== 1) continue; // unsent / empty row
      text = "[attachment]";
    }
    const fromMe = Number(r.is_from_me) === 1;
    out.push({
      rowid,
      fromMe,
      text,
      at: appleNsToDate(r.date)?.toISOString() ?? null,
      sender: fromMe ? "me" : handleKey(r.handle) || "unknown",
      service: r.service,
      chatGuid: r.chat_guid,
      isGroup: isGroupStyle(r.chat_style),
    });
  }
  return out.slice(-want);
}
