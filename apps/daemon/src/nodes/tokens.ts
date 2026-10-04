// Node tokens (docs/CLOUD-SPEC.md "Hub routes"). A token is minted once on
// the hub (`POST /api/nodes/tokens`), shown to the owner once, and stored only
// as its SHA-256 in settings `nodes.tokens` as `{id, name, hash, createdAt,
// lastUsedAt}`. A node presents it as `Authorization: Bearer <token>` on
// `/node/ws`; verification compares hashes in constant time.
import crypto from "node:crypto";
import { NODE_TOKENS_SETTING, NODE_TOKEN_PREFIX, type NodeTokenInfo } from "@jarvis/shared";
import * as repo from "../db/repo";

export interface NodeTokenRecord {
  id: string;
  name: string;
  /** sha256(token) hex. */
  hash: string;
  createdAt: number;
  lastUsedAt: number | null;
}

/** Settings access, injectable for tests. */
export interface TokenSettings {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

const repoSettings: TokenSettings = {
  get: (key) => repo.getSetting<unknown>(key, null),
  set: (key, value) => repo.setSetting(key, value),
};

export const TOKEN_PATTERN = /^jnt_[A-Za-z0-9_-]{32,}$/;
export const TOKEN_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

export function hashNodeToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

export function generateNodeToken(): string {
  return `${NODE_TOKEN_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
}

function readAll(s: TokenSettings): NodeTokenRecord[] {
  const raw = s.get(NODE_TOKENS_SETTING);
  if (!Array.isArray(raw)) return [];
  const out: NodeTokenRecord[] = [];
  for (const r of raw as Partial<NodeTokenRecord>[]) {
    if (!r || typeof r.id !== "string" || typeof r.name !== "string" || typeof r.hash !== "string" || !/^[0-9a-f]{64}$/.test(r.hash)) continue;
    out.push({ id: r.id, name: r.name, hash: r.hash, createdAt: typeof r.createdAt === "number" ? r.createdAt : 0, lastUsedAt: typeof r.lastUsedAt === "number" ? r.lastUsedAt : null });
  }
  return out;
}

function writeAll(s: TokenSettings, list: NodeTokenRecord[]): void {
  s.set(NODE_TOKENS_SETTING, list);
}

export class NodeTokenNameTakenError extends Error {
  readonly status = 409 as const;
  constructor(name: string) {
    super(`a node token named "${name}" already exists — revoke it first`);
    this.name = "NodeTokenNameTakenError";
  }
}

/** Hash-less view for the API. `online` is filled by the caller (registry). */
export function listNodeTokens(s: TokenSettings = repoSettings, onlineIds: ReadonlySet<string> = new Set()): NodeTokenInfo[] {
  return readAll(s)
    .map((r) => ({ id: r.id, name: r.name, createdAt: r.createdAt, lastUsedAt: r.lastUsedAt, online: onlineIds.has(r.id) }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function listNodeTokenRecords(s: TokenSettings = repoSettings): NodeTokenRecord[] {
  return readAll(s);
}

/** Mint: returns the plaintext token exactly once; only its hash is stored. */
export function mintNodeToken(name: string, s: TokenSettings = repoSettings, now = Date.now()): { token: string; record: NodeTokenRecord } {
  const n = String(name ?? "").trim();
  if (!TOKEN_NAME_PATTERN.test(n)) throw new TypeError(`invalid node token name "${name}" (lowercase letters, digits, _ and -; start with a letter; ≤32 chars)`);
  const list = readAll(s);
  if (list.some((r) => r.name === n)) throw new NodeTokenNameTakenError(n);
  const token = generateNodeToken();
  const record: NodeTokenRecord = { id: crypto.randomUUID(), name: n, hash: hashNodeToken(token), createdAt: now, lastUsedAt: null };
  writeAll(s, [...list, record]);
  return { token, record };
}

export function revokeNodeToken(id: string, s: TokenSettings = repoSettings): NodeTokenRecord | null {
  const list = readAll(s);
  const rec = list.find((r) => r.id === id) ?? null;
  if (!rec) return null;
  writeAll(
    s,
    list.filter((r) => r.id !== id),
  );
  return rec;
}

/** Constant-time lookup: a hash mismatch and an unknown token take the same path. */
export function verifyNodeToken(token: string | null | undefined, s: TokenSettings = repoSettings): NodeTokenRecord | null {
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
  const presented = Buffer.from(hashNodeToken(token), "hex");
  let found: NodeTokenRecord | null = null;
  for (const r of readAll(s)) {
    const stored = Buffer.from(r.hash, "hex");
    if (stored.length === presented.length && crypto.timingSafeEqual(stored, presented)) found = r;
  }
  return found;
}

export function touchNodeToken(id: string, s: TokenSettings = repoSettings, now = Date.now()): void {
  const list = readAll(s);
  const rec = list.find((r) => r.id === id);
  if (!rec) return;
  rec.lastUsedAt = now;
  writeAll(s, list);
}

/** `Authorization: Bearer <token>` → token, or null. */
export function bearerToken(header: string | null | undefined): string | null {
  const m = /^\s*Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return m ? m[1]! : null;
}
