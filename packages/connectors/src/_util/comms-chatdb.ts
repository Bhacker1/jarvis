// chat.db helpers for the iMessage *channel* (inbound polling). Builds on the
// pure decoding helpers in sys-messages-db (Apple epoch, attributedBody).
//
//   chatDbAccess(path)          — can we read ~/Library/Messages/chat.db? (Full Disk Access)
//   chatDbChanged(path, prev)   — mtime/size signature so we only copy when something changed
//   snapshotChatDb(path)        — copy db (+wal/shm) to a temp dir; returns the copy path + cleanup
//   buildInboundSql(lastRowId)  — incoming messages newer than a ROWID (oldest first)
//   maxRowIdSql                 — the current high-water mark
//   rowToInbound(row)           — chat.db row → InboundMessage (text or attributedBody)
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { InboundMessage } from "@jarvis/core";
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

/** Incoming (not from me) real messages after `lastRowId`, oldest first. */
export function buildInboundSql(lastRowId: number, limit = 50): string {
  const since = Math.max(0, Math.floor(lastRowId));
  const lim = Math.max(1, Math.min(500, Math.floor(limit)));
  return `
SELECT m.ROWID AS rowid, m.date AS date, m.is_from_me AS is_from_me,
       COALESCE(h.id, '') AS handle, COALESCE(c.display_name, '') AS chat_name,
       COALESCE(c.chat_identifier, '') AS chat_identifier,
       m.text AS text, hex(m.attributedBody) AS body_hex,
       m.cache_has_attachments AS has_attachments, COALESCE(m.service, '') AS service
FROM message m
LEFT JOIN handle h ON h.ROWID = m.handle_id
LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
LEFT JOIN chat c ON c.ROWID = cmj.chat_id
WHERE m.ROWID > ${since} AND m.is_from_me = 0 AND m.item_type = 0 AND m.associated_message_type = 0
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
  text: string | null;
  body_hex: string | null;
  has_attachments: number;
  service: string;
}

/** Row → InboundMessage. Returns null for rows with no recoverable text and no attachment. */
export function rowToInbound(r: InboundRow, channelId = "imessage"): InboundMessage | null {
  let text = (r.text ?? "").trim();
  if (!text && r.body_hex) text = extractAttributedBodyText(hexToBytes(r.body_hex)) ?? "";
  const hasAttachment = Number(r.has_attachments) === 1;
  if (!text && !hasAttachment) return null;
  const handle = (r.handle || "").trim();
  const senderId = handle || r.chat_identifier || "unknown";
  const at = appleNsToDate(r.date)?.toISOString() ?? null;
  return {
    channel: channelId,
    senderId,
    senderName: r.chat_name || undefined,
    text: text || "[attachment]",
    attachments: hasAttachment && !text ? [{ name: "attachment", mediaType: "application/octet-stream" }] : undefined,
    threadKey: r.chat_identifier || handle || undefined,
    raw: { rowid: Number(r.rowid), at, service: r.service, isGroup: Boolean(r.chat_identifier && r.chat_identifier.startsWith("chat")) },
  };
}
