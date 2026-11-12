// chat.db helpers for the iMessage *channel* (inbound polling). Builds on the
// pure decoding helpers in sys-messages-db (Apple epoch, attributedBody).
//
//   chatDbAccess(path)          — can we read ~/Library/Messages/chat.db? (Full Disk Access)
//   chatDbChanged(path, prev)   — mtime/size signature so we only copy when something changed
//   snapshotChatDb(path)        — copy db (+wal/shm) to a temp dir; returns the copy path + cleanup
//   buildInboundSql(lastRowId)  — every message row newer than a ROWID (oldest first)
//   inboundKind(row)            — message / from_me / tapback / associated / system / unsend
//   snapshotReader(path)        — default ChatDbReader (copy + query), injectable everywhere
//   maxRowIdSql                 — the current high-water mark
//   rowToInbound(row)           — chat.db row → InboundMessage (text or attributedBody)
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { InboundMessage } from "@jarvis/core";
import { handleKey } from "./imessage-handle";
import { appleNsToDate, extractAttributedBodyText, hexToBytes } from "./sys-messages-db";

export const CHAT_DB_PATH = join(homedir(), "Library", "Messages", "chat.db");

export interface ChatDbAccess {
  ok: boolean;
  /** Human reason; names Full Disk Access when that is the blocker. */
  reason: string;
  fullDiskAccess: boolean;
}

/** Try to read the first 16 bytes of chat.db (the SQLite magic). */
export function chatDbAccess(path: string = CHAT_DB_PATH): ChatDbAccess {
  if (process.platform !== "darwin") return { ok: false, reason: `iMessage is macOS only (running on ${process.platform}).`, fullDiskAccess: false };
  if (!existsSync(path)) return { ok: false, reason: `${path} does not exist — Messages has not been set up on this Mac.`, fullDiskAccess: true };
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const buf = new Uint8Array(16);
    readSync(fd, buf, 0, 16, 0);
    const magic = new TextDecoder().decode(buf.subarray(0, 15));
    if (magic !== "SQLite format 3") return { ok: false, reason: "chat.db is not a SQLite database.", fullDiskAccess: true };
    return { ok: true, reason: "chat.db readable (Full Disk Access granted).", fullDiskAccess: true };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      return {
        ok: false,
        fullDiskAccess: false,
        reason: "Full Disk Access is not granted: macOS blocks reading ~/Library/Messages/chat.db. Open System Settings → Privacy & Security → Full Disk Access, enable the process running the JARVIS daemon (bun / Terminal / JARVIS.app) and restart it.",
      };
    }
    return { ok: false, reason: `Cannot open chat.db: ${(e as Error).message}`, fullDiskAccess: true };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Signature of db + wal so polling can skip unchanged databases. */
export function chatDbSignature(path: string = CHAT_DB_PATH): string {
  const parts: string[] = [];
  for (const p of [path, `${path}-wal`]) {
    try {
      const st = statSync(p);
      parts.push(`${st.size}:${Math.floor(st.mtimeMs)}`);
    } catch {
      parts.push("-");
    }
  }
  return parts.join("|");
}

/** Copy chat.db and its WAL/SHM into a fresh temp dir. Caller must call cleanup(). */
export function snapshotChatDb(path: string = CHAT_DB_PATH): { copyPath: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-imsg-"));
  const dst = join(dir, "chat.db");
  copyFileSync(path, dst);
  for (const ext of ["-wal", "-shm"]) if (existsSync(path + ext)) copyFileSync(path + ext, dst + ext);
  return {
    copyPath: dst,
    cleanup() {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

export const MAX_ROWID_SQL = "SELECT COALESCE(MAX(ROWID), 0) AS max_rowid FROM message";

/**
 * Reads rows from chat.db. Injectable so tests (and Linux CI) can point at a
 * fixture database. The default copies the live db (+WAL) first, because
 * Messages holds it open and the copy is the only safe way to see recent rows.
 */
export type ChatDbReader = (sql: string) => Promise<Record<string, unknown>[]> | Record<string, unknown>[];

/** Default reader: snapshot `path` (+wal/shm) into a temp dir and query the copy with bun:sqlite. */
export function snapshotReader(path: string = CHAT_DB_PATH): ChatDbReader {
  return (sql: string) => {
    if (!existsSync(path)) throw new Error(`${path} does not exist`);
    const snap = snapshotChatDb(path);
    let db: Database | null = null;
    try {
      db = new Database(snap.copyPath);
      return db.query(sql).all() as Record<string, unknown>[];
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
      snap.cleanup();
    }
  };
}

/** Column sets of the chat.db tables we read; older macOS lacks chat.style/guid edits etc. */
export interface ChatDbColumns {
  message: Set<string>;
  chat: Set<string>;
}

export function chatDbColumns(db: Database): ChatDbColumns {
  const cols = (t: string) => new Set((db.query(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name));
  return { message: cols("message"), chat: cols("chat") };
}

/** Modern (macOS 13+) chat.db: every optional column present. */
export const MODERN_CHATDB_COLUMNS: ChatDbColumns = {
  message: new Set(["date_edited", "date_retracted", "is_delivered", "is_sent", "error"]),
  chat: new Set(["guid", "style"]),
};

/** chat.style for a group conversation (45 = one-to-one). */
export const CHAT_STYLE_GROUP = 43;

/**
 * Every message row after `lastRowId`, oldest first, incoming AND from-me, including
 * tapbacks / system rows / unsends. The channel classifies each row with
 * `inboundKind()` so the high-water mark advances past rows it deliberately ignores.
 */
export function buildInboundSql(lastRowId: number, limit = 50, columns: ChatDbColumns = MODERN_CHATDB_COLUMNS): string {
  const since = Math.max(0, Math.floor(lastRowId));
  const lim = Math.max(1, Math.min(500, Math.floor(limit)));
  const mc = (name: string, fallback = "0") => (columns.message.has(name) ? `COALESCE(m.${name}, ${fallback})` : fallback);
  const guid = columns.chat.has("guid") ? "COALESCE(c.guid, '')" : "''";
  const style = columns.chat.has("style") ? "COALESCE(c.style, 0)" : "0";
  return `
SELECT m.ROWID AS rowid, m.date AS date, m.is_from_me AS is_from_me,
       COALESCE(h.id, '') AS handle, COALESCE(c.display_name, '') AS chat_name,
       COALESCE(c.chat_identifier, '') AS chat_identifier,
       ${guid} AS chat_guid, ${style} AS chat_style,
       m.text AS text, hex(m.attributedBody) AS body_hex,
       m.cache_has_attachments AS has_attachments, COALESCE(m.service, '') AS service,
       COALESCE(m.item_type, 0) AS item_type, COALESCE(m.associated_message_type, 0) AS associated_message_type,
       ${mc("date_edited")} AS date_edited, ${mc("date_retracted")} AS date_retracted
FROM message m
LEFT JOIN handle h ON h.ROWID = m.handle_id
LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
LEFT JOIN chat c ON c.ROWID = cmj.chat_id
WHERE m.ROWID > ${since}
ORDER BY m.ROWID ASC
LIMIT ${lim};`.trim();
}

export interface InboundRow {
  rowid: number;
  date: number | string | null;
  is_from_me: number;
  handle: string;
  chat_name: string;
  chat_identifier: string;
  /** Messages chat GUID ("iMessage;+;chat…" for groups). Empty on very old databases. */
  chat_guid?: string;
  /** 43 = group, 45 = one-to-one. */
  chat_style?: number;
  text: string | null;
  body_hex: string | null;
  has_attachments: number;
  service: string;
  item_type?: number;
  associated_message_type?: number;
  date_edited?: number | null;
  date_retracted?: number | null;
}

/**
 * What a chat.db row is. Only "message" rows are ever delivered to the agent;
 * "from_me" rows go to the raw hook only (so the host can see the owner replied).
 * Tapbacks (associated_message_type 2000–3999), other associated items (stickers…),
 * system rows (item_type ≠ 0: renames, joins) and unsends are ignored explicitly.
 */
export type InboundKind = "message" | "from_me" | "tapback" | "associated" | "system" | "unsend";

export function inboundKind(r: Pick<InboundRow, "is_from_me" | "item_type" | "associated_message_type" | "date_retracted">): InboundKind {
  const assoc = Number(r.associated_message_type ?? 0);
  if (assoc >= 2000 && assoc < 4000) return "tapback";
  if (assoc !== 0) return "associated";
  if (Number(r.item_type ?? 0) !== 0) return "system";
  if (Number(r.date_retracted ?? 0) > 0) return "unsend";
  if (Number(r.is_from_me) === 1) return "from_me";
  return "message";
}

/** iMessage-specific `InboundMessage.raw` payload. */
export interface IMessageRaw {
  rowid: number;
  at: string | null;
  service: string;
  /** chat.style = 43. */
  isGroup: boolean;
  /** Messages chat GUID; replies to a group go here. Empty when unknown. */
  chatGuid: string;
  chatIdentifier: string;
  isFromMe: boolean;
  /** handleKey() of the sender ("" for from-me rows without a handle). */
  handleNorm: string;
  /** The group's display name (groups only). */
  groupName?: string;
  /** The sender edited this message before we first saw it (text is the final version). */
  edited?: boolean;
}

/** Row → InboundMessage. Returns null for rows with no recoverable text and no attachment. */
export function rowToInbound(r: InboundRow, channelId = "imessage"): InboundMessage | null {
  let text = (r.text ?? "").trim();
  if (!text && r.body_hex) text = extractAttributedBodyText(hexToBytes(r.body_hex)) ?? "";
  const hasAttachment = Number(r.has_attachments) === 1;
  if (!text && !hasAttachment) return null;
  const handle = (r.handle || "").trim();
  const isGroup = Number(r.chat_style ?? 0) === CHAT_STYLE_GROUP;
  const handleNorm = handleKey(handle);
  const chatGuid = (r.chat_guid ?? "").trim();
  const senderId = handleNorm || r.chat_identifier || "unknown";
  const at = appleNsToDate(r.date)?.toISOString() ?? null;
  const raw: IMessageRaw = {
    rowid: Number(r.rowid),
    at,
    service: r.service,
    isGroup,
    chatGuid,
    chatIdentifier: r.chat_identifier || "",
    isFromMe: Number(r.is_from_me) === 1,
    handleNorm,
    ...(isGroup && r.chat_name ? { groupName: r.chat_name } : {}),
    ...(Number(r.date_edited ?? 0) > 0 ? { edited: true } : {}),
  };
  return {
    channel: channelId,
    senderId,
    // A group's display_name names the group, not the person: never use it as the sender.
    senderName: isGroup ? undefined : r.chat_name || undefined,
    text: text || "[attachment]",
    attachments: hasAttachment && !text ? [{ name: "attachment", mediaType: "application/octet-stream" }] : undefined,
    threadKey: isGroup ? chatGuid || r.chat_identifier || undefined : r.chat_identifier || handle || undefined,
    raw,
  };
}
