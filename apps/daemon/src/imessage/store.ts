// iMessage data layer: contacts (per-person policy), the message log (drafts,
// sends, ignores — rate limits are computed from it) and the seen-ROWID set that
// makes inbound handling exactly-once across restarts. Tables are created by
// db/client.ts ensureIMessageSchema(); everything here is raw SQL over `sqlite`.
//
// Every handle is stored as handleKey() so "5551234567" and "+15551234567" are
// one row.
import { handleKey, type IMessageSeenStore } from "@jarvis/connectors";
import { sqlite } from "../db/client";

export type IMessagePolicy = "auto" | "draft" | "ignore";
export type IMessageVoice = "owner" | "jarvis";
export type IMessageDirection = "in" | "out";
export type IMessageLogStatus = "drafted" | "pending" | "sent" | "failed" | "delivered" | "denied" | "cancelled" | "ignored" | "sending" | "unconfirmed";

export const IMESSAGE_POLICIES: readonly IMessagePolicy[] = ["auto", "draft", "ignore"];
export const IMESSAGE_VOICES: readonly IMessageVoice[] = ["owner", "jarvis"];
export const IMESSAGE_LOG_STATUSES: readonly IMessageLogStatus[] = ["drafted", "pending", "sent", "failed", "delivered", "denied", "cancelled", "ignored", "sending", "unconfirmed"];

export interface IMessageContact {
  handleNorm: string;
  displayName: string | null;
  /** Reference into the owner's address book / CRM contacts (opaque). */
  contactRef: string | null;
  policy: IMessagePolicy;
  voice: IMessageVoice;
  allowGroup: boolean;
  notes: string | null;
  /** Free-form style instructions for this person (e.g. "no emoji, short"). */
  styleOverrides: string | null;
  updatedAt: number;
}

export interface IMessageContactInput {
  handle: string;
  displayName?: string | null;
  contactRef?: string | null;
  policy?: IMessagePolicy;
  voice?: IMessageVoice;
  allowGroup?: boolean;
  notes?: string | null;
  styleOverrides?: string | null;
}

export interface IMessageLogEntry {
  id: string;
  direction: IMessageDirection;
  handleNorm: string;
  chatGuid: string | null;
  text: string;
  status: IMessageLogStatus;
  voice: IMessageVoice | null;
  approvalId: string | null;
  /** chat.db ROWID (inbound row, or the confirmed outbound row). */
  chatRowid: number | null;
  /** Policy reason / error text. */
  reason: string | null;
  at: number;
  /** Pending auto-sends: when the timer fires (epoch ms), set at queue time. Null otherwise. */
  dueAt: number | null;
}

export type IMessageLogInput = Omit<IMessageLogEntry, "id" | "at" | "handleNorm" | "chatGuid" | "voice" | "approvalId" | "chatRowid" | "reason" | "dueAt"> & {
  handle: string;
  id?: string;
  at?: number;
  chatGuid?: string | null;
  voice?: IMessageVoice | null;
  approvalId?: string | null;
  chatRowid?: number | null;
  reason?: string | null;
  dueAt?: number | null;
};

interface ContactRow {
  handle_norm: string;
  display_name: string | null;
  contact_ref: string | null;
  policy: string;
  voice: string;
  allow_group: number;
  notes: string | null;
  style_overrides: string | null;
  updated_at: number;
}

interface LogRow {
  id: string;
  direction: string;
  handle_norm: string;
  chat_guid: string | null;
  text: string;
  status: string;
  voice: string | null;
  approval_id: string | null;
  chat_rowid: number | null;
  reason: string | null;
  at: number;
  due_at: number | null;
}

function keyOf(handle: string): string {
  const k = handleKey(handle);
  if (!k) throw new Error("imessage: empty handle");
  return k;
}

function toContact(r: ContactRow): IMessageContact {
  return {
    handleNorm: r.handle_norm,
    displayName: r.display_name,
    contactRef: r.contact_ref,
    policy: (IMESSAGE_POLICIES as readonly string[]).includes(r.policy) ? (r.policy as IMessagePolicy) : "ignore",
    voice: r.voice === "jarvis" ? "jarvis" : "owner",
    allowGroup: r.allow_group === 1,
    notes: r.notes,
    styleOverrides: r.style_overrides,
    updatedAt: r.updated_at,
  };
}

function toLog(r: LogRow): IMessageLogEntry {
  return {
    id: r.id,
    direction: r.direction === "out" ? "out" : "in",
    handleNorm: r.handle_norm,
    chatGuid: r.chat_guid,
    text: r.text,
    status: r.status as IMessageLogStatus,
    voice: r.voice === "owner" || r.voice === "jarvis" ? r.voice : null,
    approvalId: r.approval_id,
    chatRowid: r.chat_rowid,
    reason: r.reason,
    at: r.at,
    dueAt: r.due_at ?? null,
  };
}

// ---- contacts ------------------------------------------------------------

export function getContact(handle: string): IMessageContact | null {
  const k = handleKey(handle);
  if (!k) return null;
  const r = sqlite.query<ContactRow, [string]>("SELECT * FROM imessage_contacts WHERE handle_norm = ?").get(k);
  return r ? toContact(r) : null;
}

export function listContacts(): IMessageContact[] {
  return sqlite.query<ContactRow, []>("SELECT * FROM imessage_contacts ORDER BY COALESCE(display_name, handle_norm) COLLATE NOCASE").all().map(toContact);
}

/** Insert or patch a contact; fields left undefined keep their stored value (or the default on insert). */
export function upsertContact(input: IMessageContactInput, now = Date.now()): IMessageContact {
  const k = keyOf(input.handle);
  if (input.policy !== undefined && !IMESSAGE_POLICIES.includes(input.policy)) throw new Error(`imessage: invalid policy "${input.policy}"`);
  if (input.voice !== undefined && !IMESSAGE_VOICES.includes(input.voice)) throw new Error(`imessage: invalid voice "${input.voice}"`);
  const cur = getContact(k);
  const next = {
    display_name: input.displayName !== undefined ? input.displayName : cur?.displayName ?? null,
    contact_ref: input.contactRef !== undefined ? input.contactRef : cur?.contactRef ?? null,
    policy: input.policy ?? cur?.policy ?? "ignore",
    voice: input.voice ?? cur?.voice ?? "owner",
    allow_group: (input.allowGroup ?? cur?.allowGroup ?? false) ? 1 : 0,
    notes: input.notes !== undefined ? input.notes : cur?.notes ?? null,
    style_overrides: input.styleOverrides !== undefined ? input.styleOverrides : cur?.styleOverrides ?? null,
  };
  sqlite
    .query(
      `INSERT INTO imessage_contacts (handle_norm, display_name, contact_ref, policy, voice, allow_group, notes, style_overrides, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(handle_norm) DO UPDATE SET display_name = excluded.display_name, contact_ref = excluded.contact_ref,
         policy = excluded.policy, voice = excluded.voice, allow_group = excluded.allow_group, notes = excluded.notes,
         style_overrides = excluded.style_overrides, updated_at = excluded.updated_at`,
    )
    .run(k, next.display_name, next.contact_ref, next.policy, next.voice, next.allow_group, next.notes, next.style_overrides, now);
  return getContact(k)!;
}

export function deleteContact(handle: string): boolean {
  const k = handleKey(handle);
  if (!k) return false;
  return sqlite.query("DELETE FROM imessage_contacts WHERE handle_norm = ?").run(k).changes > 0;
}

// ---- log -----------------------------------------------------------------

export function addLog(input: IMessageLogInput): IMessageLogEntry {
  if (!IMESSAGE_LOG_STATUSES.includes(input.status)) throw new Error(`imessage: invalid status "${input.status}"`);
  const e: IMessageLogEntry = {
    id: input.id ?? crypto.randomUUID(),
    direction: input.direction,
    handleNorm: keyOf(input.handle),
    chatGuid: input.chatGuid ?? null,
    text: input.text ?? "",
    status: input.status,
    voice: input.voice ?? null,
    approvalId: input.approvalId ?? null,
    chatRowid: input.chatRowid ?? null,
    reason: input.reason ?? null,
    at: input.at ?? Date.now(),
    dueAt: input.dueAt ?? null,
  };
  sqlite
    .query("INSERT INTO imessage_log (id, direction, handle_norm, chat_guid, text, status, voice, approval_id, chat_rowid, reason, at, due_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(e.id, e.direction, e.handleNorm, e.chatGuid, e.text, e.status, e.voice, e.approvalId, e.chatRowid, e.reason, e.at, e.dueAt);
  return e;
}

export function getLog(id: string): IMessageLogEntry | null {
  const r = sqlite.query<LogRow, [string]>("SELECT * FROM imessage_log WHERE id = ?").get(id);
  return r ? toLog(r) : null;
}

export function getLogByApproval(approvalId: string): IMessageLogEntry | null {
  const r = sqlite.query<LogRow, [string]>("SELECT * FROM imessage_log WHERE approval_id = ? ORDER BY at DESC LIMIT 1").get(approvalId);
  return r ? toLog(r) : null;
}

/** Change status (and optionally text / approval / chat ROWID / reason). Returns the updated entry or null. */
export function updateLog(id: string, patch: Partial<Pick<IMessageLogEntry, "status" | "text" | "approvalId" | "chatRowid" | "reason" | "voice">>): IMessageLogEntry | null {
  const cur = getLog(id);
  if (!cur) return null;
  if (patch.status !== undefined && !IMESSAGE_LOG_STATUSES.includes(patch.status)) throw new Error(`imessage: invalid status "${patch.status}"`);
  const n = { ...cur, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as IMessageLogEntry;
  sqlite.query("UPDATE imessage_log SET status = ?, text = ?, approval_id = ?, chat_rowid = ?, reason = ?, voice = ? WHERE id = ?").run(n.status, n.text, n.approvalId, n.chatRowid, n.reason, n.voice, id);
  return n;
}

export interface LogQuery {
  handle?: string;
  direction?: IMessageDirection;
  statuses?: IMessageLogStatus[];
  /** Inclusive lower bound on `at` (epoch ms). */
  since?: number;
  limit?: number;
  chatGuid?: string;
  /** Leave this entry out (e.g. the pending send that is re-checking its own budget). */
  excludeId?: string;
}

function whereOf(q: LogQuery): { sql: string; args: (string | number)[] } {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (q.handle !== undefined) {
    where.push("handle_norm = ?");
    args.push(handleKey(q.handle));
  }
  if (q.direction) {
    where.push("direction = ?");
    args.push(q.direction);
  }
  if (q.statuses?.length) {
    where.push(`status IN (${q.statuses.map(() => "?").join(", ")})`);
    args.push(...q.statuses);
  }
  if (q.since !== undefined) {
    where.push("at >= ?");
    args.push(q.since);
  }
  if (q.chatGuid !== undefined) {
    where.push("chat_guid = ?");
    args.push(q.chatGuid);
  }
  if (q.excludeId !== undefined) {
    where.push("id <> ?");
    args.push(q.excludeId);
  }
  return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", args };
}

/** Newest first. */
export function listLog(q: LogQuery = {}): IMessageLogEntry[] {
  const w = whereOf(q);
  const limit = Math.max(1, Math.min(1000, Math.floor(q.limit ?? 100)));
  return sqlite.query<LogRow, (string | number)[]>(`SELECT * FROM imessage_log ${w.sql} ORDER BY at DESC, rowid DESC LIMIT ${limit}`).all(...w.args).map(toLog);
}

export function countLog(q: LogQuery = {}): number {
  const w = whereOf(q);
  return sqlite.query<{ n: number }, (string | number)[]>(`SELECT COUNT(*) AS n FROM imessage_log ${w.sql}`).get(...w.args)?.n ?? 0;
}

/** `at` of every matching row (oldest first) — the raw material for sliding windows. */
export function logTimes(q: LogQuery = {}): number[] {
  const w = whereOf(q);
  return sqlite.query<{ at: number }, (string | number)[]>(`SELECT at FROM imessage_log ${w.sql} ORDER BY at ASC`).all(...w.args).map((r) => r.at);
}

// ---- seen ROWIDs -----------------------------------------------------------

export function hasSeen(rowid: number): boolean {
  return sqlite.query<{ x: number }, [number]>("SELECT 1 AS x FROM imessage_seen WHERE rowid = ?").get(Math.floor(rowid)) !== null;
}

// ---- responder model calls (hourly caps) --------------------------------------

export function recordModelCall(handle: string, at = Date.now()): void {
  sqlite.query("INSERT INTO imessage_model_calls (at, handle_norm) VALUES (?, ?)").run(at, handleKey(handle));
  // Keep a day of history; the caps look back one hour.
  sqlite.query("DELETE FROM imessage_model_calls WHERE at < ?").run(at - 24 * 3600_000);
}

/** Model calls in (now - windowMs, now], for one handle or all. */
export function countModelCalls(opts: { handle?: string; now?: number; windowMs?: number } = {}): number {
  const now = opts.now ?? Date.now();
  const since = now - (opts.windowMs ?? 3600_000);
  if (opts.handle) return (sqlite.query("SELECT COUNT(*) AS n FROM imessage_model_calls WHERE at > ? AND at <= ? AND handle_norm = ?").get(since, now, handleKey(opts.handle)) as { n: number }).n;
  return (sqlite.query("SELECT COUNT(*) AS n FROM imessage_model_calls WHERE at > ? AND at <= ?").get(since, now) as { n: number }).n;
}

export function markSeen(rowid: number, now = Date.now()): void {
  sqlite.query("INSERT OR IGNORE INTO imessage_seen (rowid, seen_at) VALUES (?, ?)").run(Math.floor(rowid), now);
}

/** Keep only the newest `keep` ROWIDs (the high-water mark covers everything older). */
export function pruneSeen(keep = 5000): number {
  return sqlite.query("DELETE FROM imessage_seen WHERE rowid NOT IN (SELECT rowid FROM imessage_seen ORDER BY rowid DESC LIMIT ?)").run(Math.max(0, Math.floor(keep))).changes;
}

/** IMessageSeenStore for IMessageChannel.setSeenStore(). */
export function seenStore(): IMessageSeenStore {
  return { has: hasSeen, add: (r) => markSeen(r) };
}

/** The inbound log row for a chat.db ROWID (dedupe across restarts). */
export function getInboundByRowid(rowid: number): IMessageLogEntry | null {
  const r = sqlite.query<LogRow, [number]>("SELECT * FROM imessage_log WHERE direction = 'in' AND chat_rowid = ? LIMIT 1").get(Math.floor(rowid));
  return r ? toLog(r) : null;
}

/** Thread key used everywhere: the chat GUID for groups, else the handle key. */
export function threadKeyOf(e: { chatGuid: string | null; handleNorm: string }, isGroup: boolean): string {
  return isGroup && e.chatGuid ? e.chatGuid : e.handleNorm;
}

export interface IMessageThreadSummary {
  /** handle key (1:1) or chat GUID (group). */
  id: string;
  isGroup: boolean;
  handleNorm: string;
  chatGuid: string | null;
  last: IMessageLogEntry;
  /** Inbound messages since our last outbound in this thread. */
  unread: number;
  /** Outbound rows waiting: pending (auto-send timer) + drafted (approval). */
  pending: number;
}

/** Recent threads from imessage_log (newest activity first). A thread is a group chat GUID or a 1:1 handle. */
export function listThreadSummaries(limit = 50): IMessageThreadSummary[] {
  const rows = sqlite.query<LogRow, []>("SELECT * FROM imessage_log ORDER BY at DESC, rowid DESC LIMIT 5000").all().map(toLog);
  const byId = new Map<string, { s: IMessageThreadSummary; sawOut: boolean }>();
  for (const e of rows) {
    const isGroup = Boolean(e.chatGuid && /;\+;/.test(e.chatGuid));
    const id = threadKeyOf(e, isGroup);
    let t = byId.get(id);
    if (!t) {
      if (byId.size >= Math.max(1, limit)) continue;
      t = { s: { id, isGroup, handleNorm: e.handleNorm, chatGuid: e.chatGuid, last: e, unread: 0, pending: 0 }, sawOut: false };
      byId.set(id, t);
    }
    if (e.direction === "out") {
      if (e.status === "pending" || e.status === "drafted") t.s.pending++;
      if (e.status === "sent" || e.status === "delivered") t.sawOut = true;
    } else if (!t.sawOut) t.s.unread++;
  }
  return [...byId.values()].map((t) => t.s);
}

/** "+15551234567" → "•••4567"; "tony@stark.com" → "t•••@stark.com"; chat GUIDs → "group …abcd". */
export function maskHandle(h: string | null | undefined): string {
  const s = String(h ?? "").trim();
  if (!s) return "•••";
  if (/;[+-];/.test(s)) return `group …${s.slice(-4)}`;
  const at = s.indexOf("@");
  if (at > 0) return `${s[0]}•••${s.slice(at)}`;
  return s.length <= 4 ? "•••" : `•••${s.slice(-4)}`;
}
