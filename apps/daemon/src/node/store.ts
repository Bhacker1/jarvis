// Node mode's local settings/secrets store (docs/CLOUD-SPEC.md "Node protocol").
// A node never opens the hub's jarvis.db: iMessage allowlists, pairing state,
// poll high-water marks and the few secrets Mac connectors keep live in a tiny
// key/value SQLite at `~/.jarvis2/node.db`. Secrets use the same AES-256-GCM
// scheme as apps/daemon/src/secrets (own master key file, 0600, ciphertext only
// in the DB). Settings are JSON values; `null` deletes.
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface NodeStoreOptions {
  /** SQLite path, or ":memory:" (tests). */
  dbPath: string;
  /** Master key file; null = ephemeral in-memory key (tests). */
  keyPath: string | null;
}

export class NodeStore {
  private readonly db: Database;
  private readonly key: Buffer;
  readonly path: string;

  constructor(opts: NodeStoreOptions) {
    this.path = opts.dbPath;
    if (opts.dbPath !== ":memory:") fs.mkdirSync(path.dirname(opts.dbPath), { recursive: true });
    this.db = new Database(opts.dbPath, { create: true });
    if (opts.dbPath !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS node_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS node_secrets (key TEXT PRIMARY KEY, ciphertext TEXT NOT NULL, nonce TEXT NOT NULL, updated_at INTEGER NOT NULL);
    `);
    this.key = opts.keyPath ? loadOrCreateKey(opts.keyPath) : crypto.randomBytes(32);
  }

  // ---- settings (JSON) --------------------------------------------------------

  getSetting<T = unknown>(key: string, fallback: T): T {
    const row = this.db.query<{ value: string }, [string]>("SELECT value FROM node_settings WHERE key = ?").get(key);
    if (!row) return fallback;
    try {
      const v = JSON.parse(row.value) as T | null;
      return v === null || v === undefined ? fallback : v;
    } catch {
      return fallback;
    }
  }

  /** `null`/`undefined` deletes the key. */
  setSetting(key: string, value: unknown): void {
    if (value === null || value === undefined) {
      this.db.query("DELETE FROM node_settings WHERE key = ?").run(key);
      return;
    }
    this.db
      .query("INSERT INTO node_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(key, JSON.stringify(value), Date.now());
  }

  listSettingKeys(prefix = ""): string[] {
    const rows = this.db.query<{ key: string }, [string]>("SELECT key FROM node_settings WHERE key LIKE ? ORDER BY key").all(`${prefix.replace(/[%_]/g, "\\$&")}%`);
    return rows.map((r) => r.key);
  }

  // ---- secrets (AES-256-GCM) ---------------------------------------------------

  /** Decrypted value, or null when unset / empty / undecryptable. */
  getSecret(key: string): string | null {
    const row = this.db.query<{ ciphertext: string; nonce: string }, [string]>("SELECT ciphertext, nonce FROM node_secrets WHERE key = ?").get(key);
    if (!row) return null;
    try {
      const iv = Buffer.from(row.nonce, "base64");
      const buf = Buffer.from(row.ciphertext, "base64");
      const tag = buf.subarray(buf.length - 16);
      const enc = buf.subarray(0, buf.length - 16);
      const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
      return plain.length ? plain : null;
    } catch {
      return null;
    }
  }

  /** '' deletes (matches the hub's "empty means unset" convention). */
  setSecret(key: string, plaintext: string): void {
    if (!plaintext) {
      this.db.query("DELETE FROM node_secrets WHERE key = ?").run(key);
      return;
    }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const ciphertext = Buffer.concat([enc, cipher.getAuthTag()]).toString("base64");
    this.db
      .query("INSERT INTO node_secrets (key, ciphertext, nonce, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET ciphertext = excluded.ciphertext, nonce = excluded.nonce, updated_at = excluded.updated_at")
      .run(key, ciphertext, iv.toString("base64"), Date.now());
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }
}

function loadOrCreateKey(keyPath: string): Buffer {
  try {
    const k = fs.readFileSync(keyPath);
    if (k.length === 32) return k;
  } catch {
    /* create below */
  }
  const k = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  fs.writeFileSync(keyPath, k, { mode: 0o600 });
  return k;
}
