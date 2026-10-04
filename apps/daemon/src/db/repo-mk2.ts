// Mark II repository: typed CRUD for every table added by `ensureMk2Schema()`
// (conversations, messages, memories + FTS, events, pulses, approvals,
// tool_calls, protocols, protocol_runs, channel_pairings, mcp_servers).
// Mark I repo.ts is left untouched; import both where you need both.
//
// JSON columns are (de)serialised here so callers only ever see the wire
// shapes from @jarvis/shared (which mirror @jarvis/core field-for-field).
import { and, asc, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import type {
  Actor,
  JarvisEventInput,
  StoredMessage,
  ToolCallRecord as CoreToolCallRecord,
  ToolRisk,
} from "@jarvis/core";
import type {
  AgentConversation,
  AgentMessage,
  Approval,
  ApprovalStatus,
  CallBackend,
  CallRecord,
  CallStatus,
  CallTranscriptEntry,
  ChannelPairing,
  JarvisEvent,
  McpServer,
  Memory,
  MemoryKind,
  MemorySearchHit,
  MemorySource,
  PairingStatus,
  Protocol,
  ProtocolDefinition,
  ProtocolRun,
  ProtocolRunLogEntry,
  ProtocolRunStatus,
  ProtocolStatus,
  ProtocolTrigger,
  Pulse,
  ToolCallDecision,
  ToolCallRecord,
} from "@jarvis/shared";
import { MAIN_CONVERSATION_ID, PULSE_CONVERSATION_ID } from "@jarvis/shared";
import { db, isFtsAvailable, sqlite } from "./client";
import {
  approvals,
  channelPairings,
  conversations,
  events,
  mcpServers,
  memories,
  messages,
  protocolRuns,
  protocols,
  pulses,
  toolCalls,
} from "./schema";
import { now, uuid } from "../util/ids";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Drizzle's bun-sqlite `.run()` is typed `void` but returns `{changes}` at runtime. */
function changesOf(res: unknown): number {
  return Number((res as { changes?: number } | null | undefined)?.changes ?? 0);
}

function toJson(v: unknown): string {
  try {
    return JSON.stringify(v ?? null);
  } catch {
    return "null";
  }
}

function fromJson<T>(s: string | null | undefined, fallback: T): T {
  if (s == null || s === "") return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

/** 4-char approval codes from an unambiguous alphabet (no 0/O/1/I/L). */
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
function randomCode(len: number, alphabet = CODE_ALPHABET): string {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let out = "";
  for (let i = 0; i < len; i++) out += alphabet[bytes[i]! % alphabet.length];
  return out;
}

function normaliseSubject(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Lower-cased word tokens (≥2 chars) for LIKE search + similarity. */
export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length >= 2);
}

/** Jaccard similarity of the token sets of two strings (0..1). */
export function tokenSimilarity(a: string, b: string): number {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
}

/** Function words + the "The user ..." scaffolding every memory sentence shares; ignored by `memorySimilarity`. */
const SIMILARITY_STOPWORDS = new Set([
  "the", "user", "users", "is", "are", "was", "be", "in", "on", "at", "of", "to", "for", "and", "or", "an", "has",
  "have", "had", "his", "her", "their", "its", "it", "that", "this", "with", "from", "by", "as", "they", "he", "she",
]);

function contentTokens(text: string): Set<string> {
  return new Set(tokenize(text.replace(/'s\b/gi, "")).filter((t) => !SIMILARITY_STOPWORDS.has(t)));
}

/**
 * Paraphrase-tolerant similarity between two memories (0..1), used for dedupe.
 * Max of: Jaccard on stopword-stripped content, Jaccard on stripped subject+content,
 * and — when one subject's tokens are contained in the other's ("Location" ⊂ "Home
 * location") — the overlap coefficient (|A∩B| / min(|A|,|B|)) of the combined tokens.
 */
export function memorySimilarity(a: { subject: string; content: string }, b: { subject: string; content: string }): number {
  const jaccard = (x: Set<string>, y: Set<string>) => {
    if (x.size === 0 || y.size === 0) return 0;
    let inter = 0;
    for (const t of x) if (y.has(t)) inter++;
    return inter / (x.size + y.size - inter);
  };
  const ca = contentTokens(a.content);
  const cb = contentTokens(b.content);
  const fa = contentTokens(`${a.subject} ${a.content}`);
  const fb = contentTokens(`${b.subject} ${b.content}`);
  let score = Math.max(tokenSimilarity(a.content, b.content), jaccard(ca, cb), jaccard(fa, fb));
  const sa = contentTokens(a.subject);
  const sb = contentTokens(b.subject);
  const contained = sa.size > 0 && sb.size > 0 && ([...sa].every((t) => sb.has(t)) || [...sb].every((t) => sa.has(t)));
  if (contained && fa.size > 0 && fb.size > 0) {
    let inter = 0;
    for (const t of fa) if (fb.has(t)) inter++;
    score = Math.max(score, inter / Math.min(fa.size, fb.size));
  }
  return Math.min(1, score);
}

/** Build a safe FTS5 MATCH expression: each token quoted, OR-joined. */
export function ftsQuery(text: string, mode: "or" | "and" = "or"): string | null {
  const toks = tokenize(text).slice(0, 24);
  if (toks.length === 0) return null;
  return toks.map((t) => `"${t.replace(/"/g, '""')}"`).join(mode === "or" ? " OR " : " ");
}

export const DAY_MS = 24 * 60 * 60 * 1000;

// ===========================================================================
// §4 conversations + messages
// ===========================================================================

type ConversationRow = typeof conversations.$inferSelect;
type MessageRow = typeof messages.$inferSelect;

function toConversation(r: ConversationRow): AgentConversation {
  return {
    id: r.id,
    title: r.title ?? null,
    channelOrigin: r.channelOrigin ?? null,
    summary: r.summary ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function toMessage(r: MessageRow): AgentMessage {
  return {
    id: r.id,
    conversationId: r.conversationId,
    role: r.role as AgentMessage["role"],
    content: fromJson<unknown>(r.contentJson, r.text),
    text: r.text,
    model: r.model ?? null,
    provider: (r.provider ?? null) as AgentMessage["provider"],
    createdAt: r.createdAt,
  };
}

export function createConversation(data: {
  id?: string;
  title?: string | null;
  channelOrigin?: string | null;
}): AgentConversation {
  const id = data.id ?? uuid();
  const ts = now();
  db.insert(conversations)
    .values({
      id,
      title: data.title ?? null,
      channelOrigin: data.channelOrigin ?? null,
      summary: null,
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
  return getConversation(id)!;
}

export function getConversation(id: string): AgentConversation | null {
  const r = db.select().from(conversations).where(eq(conversations.id, id)).get();
  return r ? toConversation(r) : null;
}

/** The single shared thread every channel continues (spec §4). Created on demand. */
export function getOrCreateMain(): AgentConversation {
  return (
    getConversation(MAIN_CONVERSATION_ID) ??
    createConversation({ id: MAIN_CONVERSATION_ID, title: "JARVIS", channelOrigin: null })
  );
}

/** Dedicated conversation for Pulse turns (spec §7). Created on demand. */
export function getOrCreatePulseConversation(): AgentConversation {
  return (
    getConversation(PULSE_CONVERSATION_ID) ??
    createConversation({ id: PULSE_CONVERSATION_ID, title: "Pulse", channelOrigin: "pulse" })
  );
}

export function listConversations(limit = 50): AgentConversation[] {
  const rows = sqlite
    .query<
      ConversationRow & { message_count: number; last_message_at: number | null },
      [number]
    >(
      `SELECT c.id, c.title, c.channel_origin AS channelOrigin, c.summary,
              c.created_at AS createdAt, c.updated_at AS updatedAt,
              (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
              (SELECT max(created_at) FROM messages m WHERE m.conversation_id = c.id) AS last_message_at
       FROM conversations c
       ORDER BY c.updated_at DESC
       LIMIT ?`,
    )
    .all(limit);
  return rows.map((r) => ({
    ...toConversation(r),
    messageCount: r.message_count,
    lastMessageAt: r.last_message_at ?? null,
  }));
}

export function setConversationSummary(id: string, summary: string | null) {
  db.update(conversations).set({ summary, updatedAt: now() }).where(eq(conversations.id, id)).run();
}

export function setConversationTitle(id: string, title: string | null) {
  db.update(conversations).set({ title, updatedAt: now() }).where(eq(conversations.id, id)).run();
}

export function touchConversation(id: string) {
  db.update(conversations).set({ updatedAt: now() }).where(eq(conversations.id, id)).run();
}

/** Deletes the conversation and its messages. `main` is cleared, not deleted. */
export function deleteConversation(id: string): boolean {
  const existing = getConversation(id);
  if (!existing) return false;
  db.transaction((tx) => {
    tx.delete(messages).where(eq(messages.conversationId, id)).run();
    if (id === MAIN_CONVERSATION_ID || id === PULSE_CONVERSATION_ID) {
      tx.update(conversations).set({ summary: null, updatedAt: now() }).where(eq(conversations.id, id)).run();
    } else {
      tx.delete(conversations).where(eq(conversations.id, id)).run();
    }
  });
  return true;
}

/** Appends messages in order (same createdAt order preserved) and touches the conversation. */
export function appendMessages(conversationId: string, msgs: StoredMessage[]): AgentMessage[] {
  if (msgs.length === 0) return [];
  const out: AgentMessage[] = [];
  db.transaction((tx) => {
    let ts = now();
    for (const m of msgs) {
      const id = uuid();
      // Strictly increasing timestamps so ordering is stable within a batch.
      ts = Math.max(ts + 1, m.createdAt || 0);
      tx.insert(messages)
        .values({
          id,
          conversationId,
          role: m.role,
          contentJson: toJson(m.content),
          text: m.text ?? "",
          model: m.model ?? null,
          provider: m.provider ?? null,
          createdAt: ts,
        })
        .run();
      out.push({
        id,
        conversationId,
        role: m.role,
        content: m.content,
        text: m.text ?? "",
        model: m.model ?? null,
        provider: (m.provider ?? null) as AgentMessage["provider"],
        createdAt: ts,
      });
    }
    tx.update(conversations).set({ updatedAt: ts }).where(eq(conversations.id, conversationId)).run();
  });
  return out;
}

/** The most recent `limit` messages in chronological order. */
export function listMessages(conversationId: string, limit = 60): AgentMessage[] {
  const rows = db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(desc(messages.createdAt))
    .limit(limit)
    .all();
  return rows.reverse().map(toMessage);
}

/** Messages older than the newest `keep` — the ones a rolling summary should cover. */
export function listMessagesBefore(conversationId: string, keep = 60, limit = 200): AgentMessage[] {
  const rows = db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(desc(messages.createdAt))
    .limit(limit)
    .offset(keep)
    .all();
  return rows.reverse().map(toMessage);
}

/** Convert persisted messages back into the provider-neutral replay shape. */
export function toStoredMessages(rows: AgentMessage[]): StoredMessage[] {
  return rows.map((m) => ({
    role: m.role,
    content: m.content,
    text: m.text,
    model: m.model,
    provider: m.provider,
    createdAt: m.createdAt,
  }));
}

export function countMessages(conversationId: string): number {
  const r = db
    .select({ c: sql<number>`count(*)` })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .get();
  return r?.c ?? 0;
}

export function deleteMessagesBefore(conversationId: string, beforeTs: number): number {
  const res = db
    .delete(messages)
    .where(and(eq(messages.conversationId, conversationId), lt(messages.createdAt, beforeTs)))
    .run();
  return changesOf(res);
}

/**
 * Housekeeping: keep only the newest `keep` messages of a conversation and
 * delete the rest. Returns the number of rows deleted. Rows are ranked by
 * (created_at, id) so the cut is exact even when timestamps collide.
 */
export function trimConversation(conversationId: string, keep = 200): number {
  const k = Math.max(0, Math.floor(keep));
  const res = db.run(sql`
    DELETE FROM ${messages}
    WHERE ${messages.conversationId} = ${conversationId}
      AND ${messages.id} IN (
        SELECT ${messages.id} FROM ${messages}
        WHERE ${messages.conversationId} = ${conversationId}
        ORDER BY ${messages.createdAt} DESC, ${messages.id} DESC
        LIMIT -1 OFFSET ${k}
      )`);
  return changesOf(res);
}

// ===========================================================================
// §6 memories (+ FTS5 search with LIKE fallback)
// ===========================================================================

type MemoryRow = typeof memories.$inferSelect;

function toMemory(r: MemoryRow): Memory {
  return {
    id: r.id,
    kind: r.kind as MemoryKind,
    subject: r.subject,
    content: r.content,
    confidence: r.confidence,
    source: r.source as MemorySource,
    sourceRef: r.sourceRef ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    lastUsedAt: r.lastUsedAt ?? null,
    pinned: !!r.pinned,
    archived: !!r.archived,
  };
}

export function insertMemory(data: {
  kind: MemoryKind;
  subject: string;
  content: string;
  confidence?: number;
  source?: MemorySource;
  sourceRef?: string | null;
  pinned?: boolean;
}): Memory {
  const id = uuid();
  const ts = now();
  db.insert(memories)
    .values({
      id,
      kind: data.kind,
      subject: data.subject.trim(),
      content: data.content.trim(),
      confidence: clamp01(data.confidence ?? 0.8),
      source: data.source ?? "user",
      sourceRef: data.sourceRef ?? null,
      createdAt: ts,
      updatedAt: ts,
      lastUsedAt: null,
      pinned: !!data.pinned,
      archived: false,
    })
    .run();
  return getMemory(id)!;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0.8;
  return Math.min(1, Math.max(0, n));
}

export function getMemory(id: string): Memory | null {
  const r = db.select().from(memories).where(eq(memories.id, id)).get();
  return r ? toMemory(r) : null;
}

export function updateMemory(
  id: string,
  patch: Partial<Pick<Memory, "kind" | "subject" | "content" | "confidence" | "pinned" | "archived" | "source" | "sourceRef">>,
): Memory | null {
  const set: Partial<MemoryRow> = { updatedAt: now() };
  if (patch.kind !== undefined) set.kind = patch.kind;
  if (patch.source !== undefined) set.source = patch.source;
  if (patch.sourceRef !== undefined) set.sourceRef = patch.sourceRef;
  if (patch.subject !== undefined) set.subject = patch.subject.trim();
  if (patch.content !== undefined) set.content = patch.content.trim();
  if (patch.confidence !== undefined) set.confidence = clamp01(patch.confidence);
  if (patch.pinned !== undefined) set.pinned = patch.pinned;
  if (patch.archived !== undefined) set.archived = patch.archived;
  db.update(memories).set(set).where(eq(memories.id, id)).run();
  return getMemory(id);
}

export function deleteMemory(id: string): boolean {
  const res = db.delete(memories).where(eq(memories.id, id)).run();
  return changesOf(res) > 0;
}

export function archiveMemory(id: string, archived = true): Memory | null {
  return updateMemory(id, { archived });
}

export function pinMemory(id: string, pinned = true): Memory | null {
  return updateMemory(id, { pinned });
}

/** Marks memories as recalled (used for ranking + pruning). */
export function touchMemoriesUsed(ids: string[]) {
  if (ids.length === 0) return;
  db.update(memories).set({ lastUsedAt: now() }).where(inArray(memories.id, ids)).run();
}

export function listMemories(opts: {
  kind?: MemoryKind;
  pinned?: boolean;
  includeArchived?: boolean;
  limit?: number;
  offset?: number;
  /** Only memories created after this timestamp. */
  since?: number;
} = {}): Memory[] {
  const conds = [];
  if (!opts.includeArchived) conds.push(eq(memories.archived, false));
  if (opts.kind) conds.push(eq(memories.kind, opts.kind));
  if (opts.pinned !== undefined) conds.push(eq(memories.pinned, opts.pinned));
  if (opts.since !== undefined) conds.push(gt(memories.createdAt, opts.since));
  let q = db
    .select()
    .from(memories)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(memories.pinned), desc(memories.updatedAt))
    .limit(opts.limit ?? 100)
    .$dynamic();
  if (opts.offset) q = q.offset(opts.offset);
  return q.all().map(toMemory);
}

export function listPinnedMemories(limit = 20): Memory[] {
  return listMemories({ pinned: true, limit });
}

export function countMemories(opts: { since?: number; includeArchived?: boolean } = {}): number {
  const conds = [];
  if (!opts.includeArchived) conds.push(eq(memories.archived, false));
  if (opts.since !== undefined) conds.push(gt(memories.createdAt, opts.since));
  const r = db
    .select({ c: sql<number>`count(*)` })
    .from(memories)
    .where(conds.length ? and(...conds) : undefined)
    .get();
  return r?.c ?? 0;
}

/**
 * Full-text search. FTS5 + bm25 when available (score = -bm25, higher is
 * better), otherwise a LIKE scan over subject/content ranked by token overlap.
 */
export function searchMemories(
  query: string,
  opts: { limit?: number; kinds?: MemoryKind[]; includeArchived?: boolean } = {},
): MemorySearchHit[] {
  const limit = Math.min(Math.max(opts.limit ?? 8, 1), 100);
  const kindFilter = (m: Memory) => !opts.kinds || opts.kinds.length === 0 || opts.kinds.includes(m.kind);
  const archivedFilter = (m: Memory) => opts.includeArchived || !m.archived;

  if (isFtsAvailable()) {
    const match = ftsQuery(query, "or");
    if (!match) return [];
    try {
      // bm25 weights: subject matches count 2x content matches.
      const rows = sqlite
        .query<MemoryRow & { score: number }, [string, number]>(
          `SELECT m.id, m.kind, m.subject, m.content, m.confidence, m.source,
                  m.source_ref AS sourceRef, m.created_at AS createdAt, m.updated_at AS updatedAt,
                  m.last_used_at AS lastUsedAt, m.pinned, m.archived,
                  -bm25(memories_fts, 0.0, 2.0, 1.0) AS score
           FROM memories_fts f
           JOIN memories m ON m.id = f.memory_id
           WHERE memories_fts MATCH ?
           ORDER BY score DESC
           LIMIT ?`,
        )
        .all(match, limit * 4);
      return rows
        .map((r) => ({ memory: toMemory(r), score: Number(r.score) }))
        .filter((h) => kindFilter(h.memory) && archivedFilter(h.memory))
        .slice(0, limit);
    } catch {
      // Malformed MATCH or index trouble → fall through to LIKE.
    }
  }

  return likeSearchMemories(query, limit, kindFilter, archivedFilter);
}

function likeSearchMemories(
  query: string,
  limit: number,
  kindFilter: (m: Memory) => boolean,
  archivedFilter: (m: Memory) => boolean,
): MemorySearchHit[] {
  const toks = tokenize(query).slice(0, 12);
  if (toks.length === 0) return [];
  const where = toks
    .map(() => "(lower(subject) LIKE ? ESCAPE '\\' OR lower(content) LIKE ? ESCAPE '\\')")
    .join(" OR ");
  const params: string[] = [];
  for (const t of toks) {
    const like = `%${t.replace(/[%_\\]/g, (c) => "\\" + c)}%`;
    params.push(like, like);
  }
  const rows = sqlite
    .query<MemoryRow, string[]>(
      `SELECT id, kind, subject, content, confidence, source, source_ref AS sourceRef,
              created_at AS createdAt, updated_at AS updatedAt, last_used_at AS lastUsedAt,
              pinned, archived
       FROM memories WHERE ${where} LIMIT 500`,
    )
    .all(...params);
  const hits = rows
    .map((r) => {
      const m = toMemory(r);
      const hay = `${m.subject} ${m.content}`;
      const score = tokenSimilarity(query, hay) + (m.subject.toLowerCase().includes(query.toLowerCase()) ? 0.5 : 0);
      return { memory: m, score };
    })
    .filter((h) => kindFilter(h.memory) && archivedFilter(h.memory))
    .sort((a, b) => b.score - a.score);
  return hits.slice(0, limit);
}

/**
 * Dedupe lookup for memory extraction (spec §6): a memory is a duplicate when
 * (a) the normalised subject matches exactly (optionally same kind), or
 * (b) an FTS/LIKE candidate's content is ≥ `threshold` token-similar (default 0.6).
 * Returns the best existing match with its similarity, or null.
 */
export function findDuplicateMemory(
  candidate: { subject: string; content: string; kind?: MemoryKind },
  opts: { threshold?: number; includeArchived?: boolean } = {},
): { memory: Memory; score: number; reason: "subject" | "content" } | null {
  const threshold = opts.threshold ?? 0.6;
  const subj = normaliseSubject(candidate.subject);
  if (subj) {
    const rows = sqlite
      .query<MemoryRow, [string]>(
        `SELECT id, kind, subject, content, confidence, source, source_ref AS sourceRef,
                created_at AS createdAt, updated_at AS updatedAt, last_used_at AS lastUsedAt,
                pinned, archived
         FROM memories WHERE lower(trim(subject)) = ? ORDER BY updated_at DESC LIMIT 20`,
      )
      .all(subj);
    for (const r of rows) {
      const m = toMemory(r);
      if (!opts.includeArchived && m.archived) continue;
      if (candidate.kind && m.kind !== candidate.kind) continue;
      return { memory: m, score: 1, reason: "subject" };
    }
  }
  const hits = searchMemories(`${candidate.subject} ${candidate.content}`, {
    limit: 10,
    includeArchived: opts.includeArchived,
    kinds: candidate.kind ? [candidate.kind] : undefined,
  });
  let best: { memory: Memory; score: number } | null = null;
  for (const h of hits) {
    const sim = memorySimilarity(candidate, h.memory);
    if (sim >= threshold && (!best || sim > best.score)) best = { memory: h.memory, score: sim };
  }
  return best ? { ...best, reason: "content" } : null;
}

/**
 * Insert unless a duplicate exists; on duplicate, refresh content/confidence and
 * return it. A same-subject match takes the new wording, and then the row is
 * attributed to the new writer (source/sourceRef/confidence) rather than keeping
 * the old label on text it never wrote. Pinned rows never have their content
 * replaced — only their confidence bumped — so a vaguer restatement cannot
 * degrade something the user deliberately pinned.
 */
export function rememberMemory(
  data: Parameters<typeof insertMemory>[0],
  opts: { threshold?: number; mergeOnDuplicate?: boolean } = {},
): { memory: Memory; created: boolean } {
  const dup = findDuplicateMemory(data, { threshold: opts.threshold });
  if (dup) {
    if (opts.mergeOnDuplicate !== false) {
      const replace = dup.reason === "subject" && !dup.memory.pinned && data.content.trim() !== dup.memory.content;
      const merged = updateMemory(dup.memory.id, {
        content: replace ? data.content : dup.memory.content,
        confidence: replace ? (data.confidence ?? 0.8) : Math.max(dup.memory.confidence, data.confidence ?? 0.8),
        ...(replace ? { source: data.source ?? "user", sourceRef: data.sourceRef ?? null } : {}),
        archived: false,
      });
      return { memory: merged ?? dup.memory, created: false };
    }
    return { memory: dup.memory, created: false };
  }
  return { memory: insertMemory(data), created: true };
}

// ===========================================================================
// §7 events + pulses
// ===========================================================================

type EventRow = typeof events.$inferSelect;

function toEvent(r: EventRow): JarvisEvent {
  return {
    id: r.id,
    type: r.type,
    title: r.title,
    data: fromJson<Record<string, unknown> | undefined>(r.dataJson, undefined),
    source: r.source,
    urgency: r.urgency as JarvisEvent["urgency"],
    fingerprint: r.fingerprint,
    at: r.at,
    handledAt: r.handledAt ?? null,
  };
}

export function eventFingerprint(e: JarvisEventInput): string {
  return (e.fingerprint && e.fingerprint.trim()) || `${e.type}:${e.title}`;
}

/**
 * Persist an event unless an identical fingerprint was seen in the last
 * `windowMs` (default 24h). Returns `{event, deduped:false}` on insert, or the
 * earlier event with `deduped:true` when dropped.
 */
export function insertEvent(
  input: JarvisEventInput,
  opts: { windowMs?: number } = {},
): { event: JarvisEvent; deduped: boolean } {
  const fp = eventFingerprint(input);
  const since = now() - (opts.windowMs ?? DAY_MS);
  const prior = db
    .select()
    .from(events)
    .where(and(eq(events.fingerprint, fp), gt(events.at, since)))
    .orderBy(desc(events.at))
    .limit(1)
    .get();
  if (prior) return { event: toEvent(prior), deduped: true };
  const id = uuid();
  const at = now();
  db.insert(events)
    .values({
      id,
      type: input.type,
      title: input.title,
      dataJson: input.data ? toJson(input.data) : null,
      source: input.source,
      urgency: input.urgency ?? "normal",
      fingerprint: fp,
      at,
      handledAt: null,
    })
    .run();
  return { event: getEvent(id)!, deduped: false };
}

export function getEvent(id: string): JarvisEvent | null {
  const r = db.select().from(events).where(eq(events.id, id)).get();
  return r ? toEvent(r) : null;
}

export function listEvents(opts: {
  limit?: number;
  unhandledOnly?: boolean;
  since?: number;
  type?: string;
} = {}): JarvisEvent[] {
  const conds = [];
  if (opts.unhandledOnly) conds.push(isNull(events.handledAt));
  if (opts.since !== undefined) conds.push(gt(events.at, opts.since));
  if (opts.type) conds.push(eq(events.type, opts.type));
  return db
    .select()
    .from(events)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(events.at))
    .limit(opts.limit ?? 100)
    .all()
    .map(toEvent);
}

/** Unhandled events in chronological order — what the next pulse should look at. */
export function listUnhandledEvents(limit = 50): JarvisEvent[] {
  return db
    .select()
    .from(events)
    .where(isNull(events.handledAt))
    .orderBy(asc(events.at))
    .limit(limit)
    .all()
    .map(toEvent);
}

export function markEventsHandled(ids: string[], at = now()): number {
  if (ids.length === 0) return 0;
  const res = db.update(events).set({ handledAt: at }).where(inArray(events.id, ids)).run();
  return changesOf(res);
}

export function countUnhandledEvents(): number {
  const r = db.select({ c: sql<number>`count(*)` }).from(events).where(isNull(events.handledAt)).get();
  return r?.c ?? 0;
}

/** Housekeeping: drop handled events older than `olderThanMs` (default 30 days). */
export function pruneEvents(olderThanMs = 30 * DAY_MS): number {
  const res = db
    .delete(events)
    .where(and(lt(events.at, now() - olderThanMs), sql`${events.handledAt} IS NOT NULL`))
    .run();
  return changesOf(res);
}

/** Housekeeping: drop pulse rows older than `olderThanMs` (default 30 days). */
export function prunePulses(olderThanMs = 30 * DAY_MS): number {
  const res = db.delete(pulses).where(lt(pulses.createdAt, now() - olderThanMs)).run();
  return changesOf(res);
}

type PulseRow = typeof pulses.$inferSelect;

function toPulse(r: PulseRow): Pulse {
  return {
    id: r.id,
    events: fromJson<JarvisEvent[]>(r.eventsJson, []),
    decision: r.decision,
    text: r.text ?? null,
    channel: r.channel ?? null,
    model: r.model ?? null,
    createdAt: r.createdAt,
  };
}

export function insertPulse(data: {
  events: JarvisEvent[];
  decision: string;
  text?: string | null;
  channel?: string | null;
  model?: string | null;
}): Pulse {
  const id = uuid();
  db.insert(pulses)
    .values({
      id,
      eventsJson: toJson(data.events),
      decision: data.decision,
      text: data.text ?? null,
      channel: data.channel ?? null,
      model: data.model ?? null,
      createdAt: now(),
    })
    .run();
  return getPulse(id)!;
}

export function getPulse(id: string): Pulse | null {
  const r = db.select().from(pulses).where(eq(pulses.id, id)).get();
  return r ? toPulse(r) : null;
}

export function listPulses(limit = 50): Pulse[] {
  return db.select().from(pulses).orderBy(desc(pulses.createdAt)).limit(limit).all().map(toPulse);
}

/** The most recent pulse that actually notified (for "don't repeat yourself"). */
export function lastNotifyingPulse(): Pulse | null {
  const r = db
    .select()
    .from(pulses)
    .where(sql`${pulses.decision} LIKE 'notify%'`)
    .orderBy(desc(pulses.createdAt))
    .limit(1)
    .get();
  return r ? toPulse(r) : null;
}

// ===========================================================================
// §2/§13 approvals
// ===========================================================================

type ApprovalRow = typeof approvals.$inferSelect;

function toApproval(r: ApprovalRow): Approval {
  return {
    id: r.id,
    code: r.code,
    toolName: r.toolName,
    input: fromJson<unknown>(r.inputJson, null),
    effect: r.effect,
    risk: r.risk as ToolRisk,
    actor: fromJson<Actor>(r.actorJson, { kind: "system" }),
    status: r.status as ApprovalStatus,
    createdAt: r.createdAt,
    resolvedAt: r.resolvedAt ?? null,
    resolvedVia: r.resolvedVia ?? null,
    expiresAt: r.expiresAt,
  };
}

function uniquePendingCode(): string {
  for (let i = 0; i < 50; i++) {
    const code = randomCode(4);
    const clash = db
      .select({ id: approvals.id })
      .from(approvals)
      .where(and(eq(approvals.code, code), eq(approvals.status, "pending")))
      .get();
    if (!clash) return code;
  }
  // Astronomically unlikely; fall back to a longer code rather than fail.
  return randomCode(6);
}

export function createApproval(data: {
  toolName: string;
  input: unknown;
  effect: string;
  risk: ToolRisk;
  actor: Actor;
  /** Default 30 min. */
  timeoutMs?: number;
}): Approval {
  const id = uuid();
  const ts = now();
  db.insert(approvals)
    .values({
      id,
      code: uniquePendingCode(),
      toolName: data.toolName,
      inputJson: toJson(data.input),
      effect: data.effect,
      risk: data.risk,
      actorJson: toJson(data.actor),
      status: "pending",
      createdAt: ts,
      resolvedAt: null,
      resolvedVia: null,
      expiresAt: ts + (data.timeoutMs ?? 30 * 60 * 1000),
    })
    .run();
  return getApproval(id)!;
}

export function getApproval(id: string): Approval | null {
  const r = db.select().from(approvals).where(eq(approvals.id, id)).get();
  return r ? toApproval(r) : null;
}

/** Pending approval by its 4-char code (case-insensitive). */
export function getPendingApprovalByCode(code: string): Approval | null {
  const r = db
    .select()
    .from(approvals)
    .where(and(eq(approvals.code, code.trim().toUpperCase()), eq(approvals.status, "pending")))
    .orderBy(desc(approvals.createdAt))
    .limit(1)
    .get();
  return r ? toApproval(r) : null;
}

/** Pending approval by id or code. */
export function findPendingApproval(idOrCode: string): Approval | null {
  const byId = getApproval(idOrCode);
  if (byId) return byId.status === "pending" ? byId : null;
  return getPendingApprovalByCode(idOrCode);
}

export function listPendingApprovals(): Approval[] {
  expireApprovals();
  return db
    .select()
    .from(approvals)
    .where(eq(approvals.status, "pending"))
    .orderBy(asc(approvals.createdAt))
    .all()
    .map(toApproval);
}

export function listApprovals(limit = 100): Approval[] {
  return db.select().from(approvals).orderBy(desc(approvals.createdAt)).limit(limit).all().map(toApproval);
}

export function countPendingApprovals(): number {
  const r = db
    .select({ c: sql<number>`count(*)` })
    .from(approvals)
    .where(and(eq(approvals.status, "pending"), gt(approvals.expiresAt, now())))
    .get();
  return r?.c ?? 0;
}

/**
 * Resolve a pending approval by id or human code. Returns the updated row, or
 * null when nothing pending matched (already resolved, expired, unknown).
 */
export function resolveApproval(
  idOrCode: string,
  decision: "approved" | "denied",
  via = "web",
): Approval | null {
  const target = findPendingApproval(idOrCode);
  if (!target) return null;
  const ts = now();
  if (target.expiresAt <= ts) {
    db.update(approvals).set({ status: "expired", resolvedAt: ts, resolvedVia: "timeout" }).where(eq(approvals.id, target.id)).run();
    return null;
  }
  const res = db
    .update(approvals)
    .set({ status: decision, resolvedAt: ts, resolvedVia: via })
    .where(and(eq(approvals.id, target.id), eq(approvals.status, "pending")))
    .run();
  if (changesOf(res) === 0) return null; // lost a race
  return getApproval(target.id);
}

/** Marks overdue pending approvals as expired. Returns how many. */
export function expireApprovals(at = now()): number {
  const res = db
    .update(approvals)
    .set({ status: "expired", resolvedAt: at, resolvedVia: "timeout" })
    .where(and(eq(approvals.status, "pending"), lt(approvals.expiresAt, at)))
    .run();
  return changesOf(res);
}

// ===========================================================================
// §13 tool_calls audit
// ===========================================================================

type ToolCallRow = typeof toolCalls.$inferSelect;

function toToolCall(r: ToolCallRow): ToolCallRecord {
  return {
    id: r.id,
    toolName: r.toolName,
    connectorId: r.connectorId ?? undefined,
    actor: fromJson<Actor>(r.actorJson, { kind: "system" }),
    input: fromJson<unknown>(r.inputJson, null),
    outputSummary: r.outputSummary,
    isError: !!r.isError,
    decision: r.decision as ToolCallDecision,
    approvalId: r.approvalId ?? null,
    startedAt: r.startedAt,
    durationMs: r.durationMs,
  };
}

const MAX_INPUT_JSON = 16_000;
const MAX_SUMMARY = 2_000;

/** Records one tool invocation. Large inputs/summaries are truncated for the audit log. */
export function insertToolCall(rec: Omit<CoreToolCallRecord, "id"> & { id?: string }): ToolCallRecord {
  const id = rec.id ?? uuid();
  let inputJson = toJson(rec.input);
  if (inputJson.length > MAX_INPUT_JSON) inputJson = toJson({ truncated: true, preview: inputJson.slice(0, MAX_INPUT_JSON) });
  db.insert(toolCalls)
    .values({
      id,
      toolName: rec.toolName,
      connectorId: rec.connectorId ?? null,
      actorJson: toJson(rec.actor),
      inputJson,
      outputSummary: (rec.outputSummary ?? "").slice(0, MAX_SUMMARY),
      isError: !!rec.isError,
      decision: rec.decision,
      approvalId: rec.approvalId ?? null,
      startedAt: rec.startedAt,
      durationMs: Math.max(0, Math.round(rec.durationMs ?? 0)),
    })
    .run();
  return getToolCall(id)!;
}

export function getToolCall(id: string): ToolCallRecord | null {
  const r = db.select().from(toolCalls).where(eq(toolCalls.id, id)).get();
  return r ? toToolCall(r) : null;
}

export function listToolCalls(opts: { limit?: number; toolName?: string; since?: number; errorsOnly?: boolean } = {}): ToolCallRecord[] {
  const conds = [];
  if (opts.toolName) conds.push(eq(toolCalls.toolName, opts.toolName));
  if (opts.since !== undefined) conds.push(gt(toolCalls.startedAt, opts.since));
  if (opts.errorsOnly) conds.push(eq(toolCalls.isError, true));
  return db
    .select()
    .from(toolCalls)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(toolCalls.startedAt))
    .limit(opts.limit ?? 100)
    .all()
    .map(toToolCall);
}

export function countToolCalls(since?: number): number {
  const r = db
    .select({ c: sql<number>`count(*)` })
    .from(toolCalls)
    .where(since !== undefined ? gt(toolCalls.startedAt, since) : undefined)
    .get();
  return r?.c ?? 0;
}

export function pruneToolCalls(olderThanMs = 90 * DAY_MS): number {
  const res = db.delete(toolCalls).where(lt(toolCalls.startedAt, now() - olderThanMs)).run();
  return changesOf(res);
}

// ===========================================================================
// §8 protocols + runs
// ===========================================================================

type ProtocolRow = typeof protocols.$inferSelect;
type ProtocolRunRow = typeof protocolRuns.$inferSelect;

function toProtocol(r: ProtocolRow): Protocol {
  return {
    id: r.id,
    name: r.name,
    goal: r.goal,
    kind: r.kind as Protocol["kind"],
    definition: fromJson<ProtocolDefinition>(r.definitionJson, { kind: "toolchain", steps: [] } as unknown as ProtocolDefinition),
    trigger: fromJson<ProtocolTrigger>(r.triggerJson, { type: "manual" }),
    policy: r.policy as Protocol["policy"],
    status: r.status as ProtocolStatus,
    createdBy: r.createdBy as Protocol["createdBy"],
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    lastRunAt: r.lastRunAt ?? null,
    runCount: r.runCount,
  };
}

export function createProtocol(data: {
  id?: string;
  name: string;
  goal?: string;
  definition: ProtocolDefinition;
  trigger?: ProtocolTrigger;
  policy?: Protocol["policy"];
  status?: ProtocolStatus;
  createdBy?: Protocol["createdBy"];
}): Protocol {
  const id = data.id ?? uuid();
  const ts = now();
  db.insert(protocols)
    .values({
      id,
      name: data.name.trim(),
      goal: data.goal ?? "",
      kind: data.definition.kind,
      definitionJson: toJson(data.definition),
      triggerJson: toJson(data.trigger ?? { type: "manual" }),
      policy: data.policy ?? "ask",
      status: data.status ?? "draft",
      createdBy: data.createdBy ?? "agent",
      createdAt: ts,
      updatedAt: ts,
      lastRunAt: null,
      runCount: 0,
    })
    .run();
  return getProtocol(id)!;
}

export function getProtocol(id: string): Protocol | null {
  const r = db.select().from(protocols).where(eq(protocols.id, id)).get();
  return r ? toProtocol(r) : null;
}

export function listProtocols(opts: { status?: ProtocolStatus | ProtocolStatus[]; limit?: number } = {}): Protocol[] {
  const statuses = opts.status ? (Array.isArray(opts.status) ? opts.status : [opts.status]) : null;
  return db
    .select()
    .from(protocols)
    .where(statuses && statuses.length ? inArray(protocols.status, statuses) : undefined)
    .orderBy(desc(protocols.updatedAt))
    .limit(opts.limit ?? 200)
    .all()
    .map(toProtocol);
}

/** Protocols whose triggers the scheduler should be watching. */
export function listActiveProtocols(): Protocol[] {
  return listProtocols({ status: "active" });
}

export function updateProtocol(
  id: string,
  patch: Partial<Pick<Protocol, "name" | "goal" | "definition" | "trigger" | "policy" | "status">>,
): Protocol | null {
  const set: Partial<ProtocolRow> = { updatedAt: now() };
  if (patch.name !== undefined) set.name = patch.name.trim();
  if (patch.goal !== undefined) set.goal = patch.goal;
  if (patch.definition !== undefined) {
    set.definitionJson = toJson(patch.definition);
    set.kind = patch.definition.kind;
  }
  if (patch.trigger !== undefined) set.triggerJson = toJson(patch.trigger);
  if (patch.policy !== undefined) set.policy = patch.policy;
  if (patch.status !== undefined) set.status = patch.status;
  db.update(protocols).set(set).where(eq(protocols.id, id)).run();
  return getProtocol(id);
}

export function setProtocolStatus(id: string, status: ProtocolStatus): Protocol | null {
  return updateProtocol(id, { status });
}

export function deleteProtocol(id: string): boolean {
  let changed = 0;
  db.transaction((tx) => {
    tx.delete(protocolRuns).where(eq(protocolRuns.protocolId, id)).run();
    changed = changesOf(tx.delete(protocols).where(eq(protocols.id, id)).run());
  });
  return changed > 0;
}

function toProtocolRun(r: ProtocolRunRow): ProtocolRun {
  return {
    id: r.id,
    protocolId: r.protocolId,
    status: r.status as ProtocolRunStatus,
    trigger: r.trigger,
    startedAt: r.startedAt ?? null,
    finishedAt: r.finishedAt ?? null,
    log: fromJson<ProtocolRunLogEntry[]>(r.logJson, []),
    outputText: r.outputText ?? null,
    error: r.error ?? null,
    createdAt: r.createdAt,
  };
}

export function createProtocolRun(data: { protocolId: string; trigger?: string; id?: string }): ProtocolRun {
  const id = data.id ?? uuid();
  db.insert(protocolRuns)
    .values({
      id,
      protocolId: data.protocolId,
      status: "queued",
      trigger: data.trigger ?? "manual",
      startedAt: null,
      finishedAt: null,
      logJson: "[]",
      outputText: null,
      error: null,
      createdAt: now(),
    })
    .run();
  return getProtocolRun(id)!;
}

export function getProtocolRun(id: string): ProtocolRun | null {
  const r = db.select().from(protocolRuns).where(eq(protocolRuns.id, id)).get();
  return r ? toProtocolRun(r) : null;
}

/** queued → running; bumps the protocol's run counter + last_run_at. */
export function startProtocolRun(id: string): ProtocolRun | null {
  const run = getProtocolRun(id);
  if (!run) return null;
  const ts = now();
  db.transaction((tx) => {
    tx.update(protocolRuns).set({ status: "running", startedAt: ts }).where(eq(protocolRuns.id, id)).run();
    tx.update(protocols)
      .set({ lastRunAt: ts, runCount: sql`${protocols.runCount} + 1`, updatedAt: ts })
      .where(eq(protocols.id, run.protocolId))
      .run();
  });
  return getProtocolRun(id);
}

export function finishProtocolRun(
  id: string,
  result: { status: "succeeded" | "failed" | "cancelled"; outputText?: string | null; error?: string | null },
): ProtocolRun | null {
  db.update(protocolRuns)
    .set({
      status: result.status,
      finishedAt: now(),
      outputText: result.outputText ?? null,
      error: result.error ?? null,
    })
    .where(eq(protocolRuns.id, id))
    .run();
  return getProtocolRun(id);
}

const MAX_RUN_LOG_ENTRIES = 2_000;

/** Appends a log entry to the run (keeps the last 2000 entries). */
export function appendProtocolRunLog(id: string, entry: Omit<ProtocolRunLogEntry, "at"> & { at?: number }): void {
  const row = db.select({ logJson: protocolRuns.logJson }).from(protocolRuns).where(eq(protocolRuns.id, id)).get();
  if (!row) return;
  const log = fromJson<ProtocolRunLogEntry[]>(row.logJson, []);
  log.push({ ...entry, at: entry.at ?? now(), message: String(entry.message).slice(0, 4000) });
  const trimmed = log.length > MAX_RUN_LOG_ENTRIES ? log.slice(log.length - MAX_RUN_LOG_ENTRIES) : log;
  db.update(protocolRuns).set({ logJson: toJson(trimmed) }).where(eq(protocolRuns.id, id)).run();
}

export function listProtocolRuns(opts: { protocolId?: string; status?: ProtocolRunStatus; limit?: number } = {}): ProtocolRun[] {
  const conds = [];
  if (opts.protocolId) conds.push(eq(protocolRuns.protocolId, opts.protocolId));
  if (opts.status) conds.push(eq(protocolRuns.status, opts.status));
  return db
    .select()
    .from(protocolRuns)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(protocolRuns.createdAt))
    .limit(opts.limit ?? 50)
    .all()
    .map(toProtocolRun);
}

/** On boot: runs left `running`/`queued` by a crash are marked failed. */
export function failStaleProtocolRuns(reason = "daemon restarted"): number {
  const res = db
    .update(protocolRuns)
    .set({ status: "failed", finishedAt: now(), error: reason })
    .where(inArray(protocolRuns.status, ["running", "queued"]))
    .run();
  return changesOf(res);
}

// ===========================================================================
// §9 channel pairings
// ===========================================================================

type PairingRow = typeof channelPairings.$inferSelect;

function toPairing(r: PairingRow): ChannelPairing {
  return {
    id: r.id,
    channel: r.channel,
    target: r.target,
    code: r.code,
    status: r.status as PairingStatus,
    label: r.label ?? null,
    createdAt: r.createdAt,
    confirmedAt: r.confirmedAt ?? null,
  };
}

function uniquePairingCode(): string {
  for (let i = 0; i < 50; i++) {
    const code = randomCode(6, "0123456789");
    const clash = db
      .select({ id: channelPairings.id })
      .from(channelPairings)
      .where(and(eq(channelPairings.code, code), eq(channelPairings.status, "pending")))
      .get();
    if (!clash) return code;
  }
  return randomCode(8, "0123456789");
}

/**
 * Create (or return the existing pending) pairing request for a channel target.
 * Already-confirmed targets are returned as-is so callers can short-circuit.
 */
export function createPairing(data: { channel: string; target: string; label?: string | null }): ChannelPairing {
  const existing = db
    .select()
    .from(channelPairings)
    .where(and(eq(channelPairings.channel, data.channel), eq(channelPairings.target, data.target), inArray(channelPairings.status, ["pending", "confirmed"])))
    .orderBy(desc(channelPairings.createdAt))
    .limit(1)
    .get();
  if (existing) return toPairing(existing);
  const id = uuid();
  db.insert(channelPairings)
    .values({
      id,
      channel: data.channel,
      target: data.target,
      code: uniquePairingCode(),
      status: "pending",
      label: data.label ?? null,
      createdAt: now(),
      confirmedAt: null,
    })
    .run();
  return getPairing(id)!;
}

export function getPairing(id: string): ChannelPairing | null {
  const r = db.select().from(channelPairings).where(eq(channelPairings.id, id)).get();
  return r ? toPairing(r) : null;
}

export function getPendingPairingByCode(code: string): ChannelPairing | null {
  const r = db
    .select()
    .from(channelPairings)
    .where(and(eq(channelPairings.code, code.trim()), eq(channelPairings.status, "pending")))
    .orderBy(desc(channelPairings.createdAt))
    .limit(1)
    .get();
  return r ? toPairing(r) : null;
}

export function listPairings(opts: { channel?: string; status?: PairingStatus } = {}): ChannelPairing[] {
  const conds = [];
  if (opts.channel) conds.push(eq(channelPairings.channel, opts.channel));
  if (opts.status) conds.push(eq(channelPairings.status, opts.status));
  return db
    .select()
    .from(channelPairings)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(channelPairings.createdAt))
    .all()
    .map(toPairing);
}

/** Confirm by id or 6-digit code. Returns null when nothing pending matched. */
export function confirmPairing(idOrCode: string, label?: string | null): ChannelPairing | null {
  let target = getPairing(idOrCode);
  if (target && target.status !== "pending") return null;
  if (!target) target = getPendingPairingByCode(idOrCode);
  if (!target) return null;
  const ts = now();
  db.transaction((tx) => {
    // Any older revoked/pending rows for the same target are superseded.
    tx.update(channelPairings)
      .set({ status: "confirmed", confirmedAt: ts, label: label ?? target!.label })
      .where(eq(channelPairings.id, target!.id))
      .run();
  });
  return getPairing(target.id);
}

export function revokePairing(id: string): ChannelPairing | null {
  const res = db
    .update(channelPairings)
    .set({ status: "revoked" })
    .where(and(eq(channelPairings.id, id), inArray(channelPairings.status, ["pending", "confirmed"])))
    .run();
  if (changesOf(res) === 0) return null;
  return getPairing(id);
}

export function isTargetAllowed(channel: string, target: string): boolean {
  const r = db
    .select({ id: channelPairings.id })
    .from(channelPairings)
    .where(and(eq(channelPairings.channel, channel), eq(channelPairings.target, target), eq(channelPairings.status, "confirmed")))
    .get();
  return !!r;
}

export function listAllowedTargets(channel: string): string[] {
  return db
    .select({ target: channelPairings.target })
    .from(channelPairings)
    .where(and(eq(channelPairings.channel, channel), eq(channelPairings.status, "confirmed")))
    .orderBy(asc(channelPairings.confirmedAt))
    .all()
    .map((r) => r.target);
}

// ===========================================================================
// §10 MCP servers
// ===========================================================================

type McpRow = typeof mcpServers.$inferSelect;

function toMcpServer(r: McpRow): McpServer {
  return {
    id: r.id,
    name: r.name,
    transport: r.transport as McpServer["transport"],
    command: r.command ?? null,
    args: fromJson<string[]>(r.argsJson, []),
    url: r.url ?? null,
    env: fromJson<Record<string, string>>(r.envJson, {}),
    trusted: !!r.trusted,
    enabled: !!r.enabled,
    createdAt: r.createdAt,
  };
}

export function createMcpServer(data: {
  name: string;
  transport: McpServer["transport"];
  command?: string | null;
  args?: string[];
  url?: string | null;
  env?: Record<string, string>;
  trusted?: boolean;
  enabled?: boolean;
}): McpServer {
  if (getMcpServerByName(data.name)) throw new Error(`MCP server "${data.name}" already exists`);
  if (data.transport === "stdio" && !data.command) throw new Error("stdio MCP servers need a command");
  if (data.transport === "http" && !data.url) throw new Error("http MCP servers need a url");
  const id = uuid();
  db.insert(mcpServers)
    .values({
      id,
      name: data.name.trim(),
      transport: data.transport,
      command: data.command ?? null,
      argsJson: toJson(data.args ?? []),
      url: data.url ?? null,
      envJson: toJson(data.env ?? {}),
      trusted: !!data.trusted,
      enabled: data.enabled ?? true,
      createdAt: now(),
    })
    .run();
  return getMcpServer(id)!;
}

export function getMcpServer(id: string): McpServer | null {
  const r = db.select().from(mcpServers).where(eq(mcpServers.id, id)).get();
  return r ? toMcpServer(r) : null;
}

export function getMcpServerByName(name: string): McpServer | null {
  const r = db.select().from(mcpServers).where(eq(mcpServers.name, name.trim())).get();
  return r ? toMcpServer(r) : null;
}

export function listMcpServers(opts: { enabledOnly?: boolean } = {}): McpServer[] {
  return db
    .select()
    .from(mcpServers)
    .where(opts.enabledOnly ? eq(mcpServers.enabled, true) : undefined)
    .orderBy(asc(mcpServers.name))
    .all()
    .map(toMcpServer);
}

export function updateMcpServer(
  id: string,
  patch: Partial<Pick<McpServer, "command" | "args" | "url" | "env" | "trusted" | "enabled">>,
): McpServer | null {
  const set: Partial<McpRow> = {};
  if (patch.command !== undefined) set.command = patch.command;
  if (patch.args !== undefined) set.argsJson = toJson(patch.args);
  if (patch.url !== undefined) set.url = patch.url;
  if (patch.env !== undefined) set.envJson = toJson(patch.env);
  if (patch.trusted !== undefined) set.trusted = patch.trusted;
  if (patch.enabled !== undefined) set.enabled = patch.enabled;
  if (Object.keys(set).length === 0) return getMcpServer(id);
  db.update(mcpServers).set(set).where(eq(mcpServers.id, id)).run();
  return getMcpServer(id);
}

export function setMcpServerTrusted(id: string, trusted: boolean): McpServer | null {
  return updateMcpServer(id, { trusted });
}

export function setMcpServerEnabled(id: string, enabled: boolean): McpServer | null {
  return updateMcpServer(id, { enabled });
}

export function deleteMcpServer(id: string): boolean {
  const res = db.delete(mcpServers).where(eq(mcpServers.id, id)).run();
  return changesOf(res) > 0;
}

/** Masks env values for API responses (never return secrets to the UI). */
export function maskMcpServer(s: McpServer): McpServer {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(s.env)) env[k] = v ? `••••${v.slice(-2)}` : "";
  return { ...s, env };
}

// ===========================================================================
// Calls (MK2-API "Calls") — raw bun:sqlite; the table lives only in client.ts DDL
// ===========================================================================

interface CallRow {
  id: string;
  backend: string;
  to: string | null;
  status: string;
  message: string;
  urgency: string;
  interactive: number;
  started_at: number;
  answered_at: number | null;
  ended_at: number | null;
  duration_sec: number | null;
  transcript_json: string | null;
  error: string | null;
}

const CALL_COLUMNS = `id, backend, "to", status, message, urgency, interactive, started_at, answered_at, ended_at, duration_sec, transcript_json, error`;

function toCallRecord(r: CallRow): CallRecord {
  const urgency = r.urgency === "low" || r.urgency === "high" ? r.urgency : "normal";
  return {
    id: r.id,
    backend: r.backend === "twilio" ? "twilio" : "pwa",
    to: r.to ?? null,
    status: r.status as CallStatus,
    message: r.message,
    urgency,
    interactive: !!r.interactive,
    startedAt: r.started_at,
    answeredAt: r.answered_at ?? null,
    endedAt: r.ended_at ?? null,
    durationSec: r.duration_sec ?? null,
    transcript: fromJson<CallTranscriptEntry[]>(r.transcript_json, []),
    error: r.error ?? null,
  };
}

export function createCall(data: {
  id?: string;
  backend: CallBackend;
  to?: string | null;
  status?: CallStatus;
  message: string;
  urgency?: CallRecord["urgency"];
  interactive?: boolean;
  startedAt?: number;
  error?: string | null;
}): CallRecord {
  const id = data.id ?? uuid();
  sqlite
    .query(
      `INSERT INTO calls (${CALL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, '[]', ?)`,
    )
    .run(id, data.backend, data.to ?? null, data.status ?? "queued", data.message, data.urgency ?? "normal", data.interactive === false ? 0 : 1, data.startedAt ?? now(), data.error ?? null);
  return getCall(id)!;
}

export function getCall(id: string): CallRecord | null {
  const r = sqlite.query<CallRow, [string]>(`SELECT ${CALL_COLUMNS} FROM calls WHERE id = ?`).get(id);
  return r ? toCallRecord(r) : null;
}

export function listCalls(opts: { limit?: number; status?: CallStatus | CallStatus[] } = {}): CallRecord[] {
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 50)));
  const statuses = opts.status === undefined ? [] : Array.isArray(opts.status) ? opts.status : [opts.status];
  if (statuses.length) {
    const marks = statuses.map(() => "?").join(", ");
    return sqlite
      .query<CallRow, string[]>(`SELECT ${CALL_COLUMNS} FROM calls WHERE status IN (${marks}) ORDER BY started_at DESC, rowid DESC LIMIT ${limit}`)
      .all(...statuses)
      .map(toCallRecord);
  }
  return sqlite.query<CallRow, []>(`SELECT ${CALL_COLUMNS} FROM calls ORDER BY started_at DESC, rowid DESC LIMIT ${limit}`).all().map(toCallRecord);
}

/** Calls that are still live (queued / ringing / in-progress). */
export function listActiveCalls(): CallRecord[] {
  return listCalls({ status: ["queued", "ringing", "in-progress"], limit: 50 });
}

export function updateCall(
  id: string,
  patch: Partial<Pick<CallRecord, "status" | "answeredAt" | "endedAt" | "durationSec" | "error" | "to">>,
): CallRecord | null {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  if (patch.status !== undefined) {
    sets.push("status = ?");
    params.push(patch.status);
  }
  if (patch.answeredAt !== undefined) {
    sets.push("answered_at = ?");
    params.push(patch.answeredAt);
  }
  if (patch.endedAt !== undefined) {
    sets.push("ended_at = ?");
    params.push(patch.endedAt);
  }
  if (patch.durationSec !== undefined) {
    sets.push("duration_sec = ?");
    params.push(patch.durationSec);
  }
  if (patch.error !== undefined) {
    sets.push("error = ?");
    params.push(patch.error);
  }
  if (patch.to !== undefined) {
    sets.push(`"to" = ?`);
    params.push(patch.to);
  }
  if (!sets.length) return getCall(id);
  params.push(id);
  sqlite.query(`UPDATE calls SET ${sets.join(", ")} WHERE id = ?`).run(...params);
  return getCall(id);
}

/** Append one line to a call's transcript (read-modify-write inside a transaction). */
export function appendCallTranscript(id: string, entry: Omit<CallTranscriptEntry, "at"> & { at?: number }): CallRecord | null {
  const tx = sqlite.transaction((callId: string, e: CallTranscriptEntry) => {
    const r = sqlite.query<Pick<CallRow, "transcript_json">, [string]>("SELECT transcript_json FROM calls WHERE id = ?").get(callId);
    if (!r) return false;
    const list = fromJson<CallTranscriptEntry[]>(r.transcript_json, []);
    list.push(e);
    sqlite.query("UPDATE calls SET transcript_json = ? WHERE id = ?").run(toJson(list), callId);
    return true;
  });
  const ok = tx(id, { role: entry.role, text: entry.text, at: entry.at ?? now() });
  return ok ? getCall(id) : null;
}

export function deleteCall(id: string): boolean {
  const res = sqlite.query("DELETE FROM calls WHERE id = ?").run(id);
  return Number((res as { changes?: number }).changes ?? 0) > 0;
}

/** Drop finished calls older than `olderThanMs` (housekeeping). */
export function pruneCalls(olderThanMs = 90 * DAY_MS): number {
  const res = sqlite.query("DELETE FROM calls WHERE ended_at IS NOT NULL AND ended_at < ?").run(now() - olderThanMs);
  return Number((res as { changes?: number }).changes ?? 0);
}
