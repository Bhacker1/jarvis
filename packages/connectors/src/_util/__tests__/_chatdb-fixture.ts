// A minimal but schema-faithful chat.db for tests (macOS 13+ columns included).
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";

export const STYLE_GROUP = 43;
export const STYLE_DIRECT = 45;

export function makeChatDb(): { path: string; db: () => Database; exec: (sql: string) => void } {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "jarvis-chatdb-fixture-"));
  const path = join(dir, "chat.db");
  const d = new Database(path);
  d.exec(`CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, style INTEGER, chat_identifier TEXT, display_name TEXT, service_name TEXT);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, date INTEGER, is_from_me INTEGER DEFAULT 0, handle_id INTEGER DEFAULT 0,
      text TEXT, attributedBody BLOB, cache_has_attachments INTEGER DEFAULT 0, service TEXT, item_type INTEGER DEFAULT 0,
      associated_message_type INTEGER DEFAULT 0, error INTEGER DEFAULT 0, is_delivered INTEGER DEFAULT 0, is_sent INTEGER DEFAULT 0,
      is_read INTEGER DEFAULT 0, date_edited INTEGER DEFAULT 0, date_retracted INTEGER DEFAULT 0);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);`);
  d.close();
  const exec = (sql: string) => {
    const x = new Database(path);
    try {
      x.exec(sql);
    } finally {
      x.close();
    }
  };
  return { path, db: () => new Database(path), exec };
}

/** Reader that queries the fixture file directly (no snapshot copy). */
export function directReader(path: string) {
  return (sql: string) => {
    const x = new Database(path, { readonly: true });
    try {
      return x.query(sql).all() as Record<string, unknown>[];
    } finally {
      x.close();
    }
  };
}
