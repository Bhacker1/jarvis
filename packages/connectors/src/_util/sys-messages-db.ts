// Pure helpers for reading Messages' chat.db (used by the apple/messages connector).
//
// - appleNsToDate: Messages stores dates as nanoseconds since 2001-01-01 (older DBs: seconds).
// - extractAttributedBodyText: newer macOS leaves `text` NULL and keeps the body in
//   `attributedBody`, a typedstream-archived NSAttributedString. The plain string sits
//   right after the "NSString" class name + a small marker; this pulls it out without
//   a full typedstream parser. Returns null when the layout is not recognised.
// - buildRecentMessagesSql: the query used against a temp copy of the DB.

import { tryNormalizeHandle } from "./imessage-handle";

const APPLE_EPOCH_OFFSET_S = 978_307_200; // 2001-01-01T00:00:00Z in unix seconds

/** Convert a chat.db `date` value (ns or s since 2001-01-01) to a JS Date. */
export function appleNsToDate(v: number | string | null | undefined): Date | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "string" ? Number(v) : v;
  if (!Number.isFinite(n) || n === 0) return null;
  // Values > 1e12 are nanoseconds (post-High Sierra); otherwise seconds.
  const seconds = Math.abs(n) > 1e12 ? n / 1e9 : n;
  return new Date((seconds + APPLE_EPOCH_OFFSET_S) * 1000);
}

/**
 * Extract the plain text from a typedstream NSAttributedString blob.
 * Layout (observed on macOS 12–26): … "NSString" 0x01 0x94 0x84 0x01 0x2B <len> <utf8 bytes> …
 * where <len> is one byte, or 0x81 followed by a little-endian uint16, or 0x82 + uint32.
 */
export function extractAttributedBodyText(blob: Uint8Array | null | undefined): string | null {
  if (!blob || blob.length < 16) return null;
  const marker = new TextEncoder().encode("NSString");
  const idx = indexOf(blob, marker);
  if (idx < 0) return null;
  let i = idx + marker.length;
  // Skip the class-reference bytes up to and including 0x2B ('+').
  const plusIdx = indexOfByte(blob, 0x2b, i, i + 16);
  if (plusIdx < 0) return null;
  i = plusIdx + 1;
  if (i >= blob.length) return null;
  let len: number;
  const b = blob[i]!;
  if (b === 0x81) {
    if (i + 2 >= blob.length) return null;
    len = blob[i + 1]! | (blob[i + 2]! << 8);
    i += 3;
  } else if (b === 0x82) {
    if (i + 4 >= blob.length) return null;
    len = (blob[i + 1]! | (blob[i + 2]! << 8) | (blob[i + 3]! << 16) | (blob[i + 4]! << 24)) >>> 0;
    i += 5;
  } else {
    len = b;
    i += 1;
  }
  if (len <= 0 || i + len > blob.length) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(blob.subarray(i, i + len));
    // Strip the object-replacement char used for attachments and trim.
    const cleaned = text.replace(/￼/g, "").trim();
    return cleaned.length ? cleaned : null;
  } catch {
    return null;
  }
}

/** Hex string (sqlite hex()) → bytes. */
export function hexToBytes(hex: string | null | undefined): Uint8Array | null {
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function indexOf(hay: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i <= hay.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

function indexOfByte(hay: Uint8Array, byte: number, from: number, to: number): number {
  for (let i = from; i < Math.min(to, hay.length); i++) if (hay[i] === byte) return i;
  return -1;
}

export interface RecentMessagesQuery {
  limit: number;
  /** Filter by handle (phone/email) or chat display name substring, case-insensitive. */
  contact?: string;
  /** Only messages newer than this many hours. */
  sinceHours?: number;
  unreadOnly?: boolean;
}

/** Escape a value for a single-quoted SQLite literal. */
export function sqlQuote(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

/** SQL for the most recent messages with handle + chat info. Attributed body comes back as hex. */
export function buildRecentMessagesSql(q: RecentMessagesQuery): string {
  const where: string[] = ["m.item_type = 0", "m.associated_message_type = 0"];
  if (q.unreadOnly) where.push("m.is_read = 0", "m.is_from_me = 0");
  if (q.sinceHours && q.sinceHours > 0) {
    where.push(`m.date >= ((strftime('%s','now') - ${Math.floor(q.sinceHours * 3600)}) - ${APPLE_EPOCH_OFFSET_S}) * 1000000000`);
  }
  if (q.contact) {
    const like = sqlQuote(`%${q.contact.replace(/[%_]/g, "")}%`);
    // Handles compare by identity: "5551234567" must find "+15551234567" (and vice versa),
    // so phone filters match on the national digits and emails on the lowercased address.
    const key = tryNormalizeHandle(q.contact);
    const handleLike = key ? sqlQuote(`%${(key.includes("@") ? key : key.replace(/^\+1(?=\d{10}$)/, "").replace(/^\+/, "")).replace(/[%_]/g, "")}%`) : like;
    where.push(`(h.id LIKE ${handleLike} OR c.display_name LIKE ${like} OR c.chat_identifier LIKE ${handleLike})`);
  }
  const limit = Math.max(1, Math.min(500, Math.floor(q.limit)));
  return `
SELECT m.ROWID AS rowid, m.date AS date, m.is_from_me AS is_from_me, m.is_read AS is_read,
       COALESCE(h.id, '') AS handle, COALESCE(c.display_name, '') AS chat_name,
       COALESCE(c.chat_identifier, '') AS chat_identifier,
       m.text AS text, hex(m.attributedBody) AS body_hex,
       m.cache_has_attachments AS has_attachments, COALESCE(m.service, '') AS service
FROM message m
LEFT JOIN handle h ON h.ROWID = m.handle_id
LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
LEFT JOIN chat c ON c.ROWID = cmj.chat_id
WHERE ${where.join(" AND ")}
ORDER BY m.date DESC
LIMIT ${limit};`.trim();
}

export interface MessageRow {
  rowid: number;
  date: number;
  is_from_me: number;
  is_read: number;
  handle: string;
  chat_name: string;
  chat_identifier: string;
  text: string | null;
  body_hex: string | null;
  has_attachments: number;
  service: string;
}

export interface NormalisedMessage {
  id: number;
  at: string; // ISO
  fromMe: boolean;
  read: boolean;
  contact: string; // handle or chat name
  chat: string;
  service: string;
  text: string;
  hasAttachments: boolean;
}

/** Turn a raw row into a model-friendly record, recovering text from attributedBody when needed. */
export function normaliseMessageRow(r: MessageRow): NormalisedMessage {
  let text = (r.text ?? "").trim();
  if (!text && r.body_hex) text = extractAttributedBodyText(hexToBytes(r.body_hex)) ?? "";
  if (!text) text = r.has_attachments ? "[attachment]" : "[no text]";
  const at = appleNsToDate(r.date)?.toISOString() ?? "";
  return {
    id: r.rowid,
    at,
    fromMe: r.is_from_me === 1,
    read: r.is_read === 1 || r.is_from_me === 1,
    contact: r.chat_name || r.handle || r.chat_identifier || "unknown",
    chat: r.chat_identifier || r.handle,
    service: r.service,
    text,
    hasAttachments: r.has_attachments === 1,
  };
}

/** Compact text rendering for the model. */
export function renderMessages(rows: NormalisedMessage[], tz?: string): string {
  if (!rows.length) return "No messages found.";
  return rows
    .map((m) => {
      const when = m.at ? new Date(m.at).toLocaleString("en-US", { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "?";
      const who = m.fromMe ? `me → ${m.contact}` : `${m.contact}${m.read ? "" : " (unread)"}`;
      return `[${when}] ${who}: ${m.text.length > 400 ? m.text.slice(0, 399) + "…" : m.text}`;
    })
    .join("\n");
}
