// Per-turn context injection (MK2-SPEC §6, roadmap 3e): profile summary
// (≤1200 chars) + pinned memories + the hybrid top-8 memories for the input
// (FTS bm25 ∪ vector hits over the memories mirror, reciprocal-rank fused) +
// the top-4 knowledge snippets (source-labelled, ≤300 chars each), deduped,
// marked used, and capped at CONTEXT_MAX_CHARS in total.
import { MEMORY_PROFILE_MAX_CHARS, type Memory } from "@jarvis/shared";
import { hostLog } from "../core/host";
import * as mk2 from "../db/repo-mk2";
import { snippet } from "../knowledge/chunk";
import { embedderAvailable, isEmbedderReady } from "../knowledge/embeddings";
import { fuseRanks, hybridSearch, vectorSearch, type Ranked } from "../knowledge/search";
import { getProfileText } from "./settings";
import { truncateProfile } from "./profile";

export const CONTEXT_SEARCH_LIMIT = 8;
export const CONTEXT_PINNED_LIMIT = 20;
export const CONTEXT_KNOWLEDGE_LIMIT = 4;
export const CONTEXT_SNIPPET_CHARS = 300;
/** Hard cap on profile + memories + knowledge together. */
export const CONTEXT_MAX_CHARS = 2_500;
/** The persona renderer shows at most 12 memory lines; keep the whole set visible. */
export const CONTEXT_MAX_ITEMS = 12;
/** Vector lookups that take longer than this are dropped for the turn (FTS still answers). */
export const CONTEXT_VECTOR_TIMEOUT_MS = 1_500;
export const MEMORIES_SOURCE = "memories";

export interface KnowledgeSnippet {
  source: string;
  sourceRef: string;
  title: string;
  snippet: string;
}

export interface MemoryContext {
  profileSummary: string;
  /** Pinned first, then hybrid hits, then knowledge snippets rendered as `[source] title` → snippet. */
  memories: { subject: string; content: string }[];
  /** The knowledge snippets alone (also folded into `memories` for the agent). */
  knowledge: KnowledgeSnippet[];
}

export interface MemoryContextOptions {
  searchLimit?: number;
  pinnedLimit?: number;
  knowledgeLimit?: number;
  maxChars?: number;
  /** Mark the returned memories as used (default true). */
  touch?: boolean;
  /** Skip the vector rankers (tests / offline). Default: use them when an embedder is available. */
  vector?: boolean;
}

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      () => {
        clearTimeout(t);
        resolve(fallback);
      },
    );
  });
}

/**
 * Hybrid memory ranking: FTS over `memories` ∪ cosine over the knowledge
 * mirror of memories (source "memories", source_ref = memory id), RRF-fused.
 * Returns memory ids, best first.
 */
export async function rankMemoriesHybrid(query: string, opts: { limit: number; vector?: boolean }): Promise<string[]> {
  const fts: Ranked[] = mk2.searchMemories(query, { limit: Math.max(opts.limit * 3, 24) }).map((h) => ({ id: h.memory.id, score: h.score }));
  let vec: Ranked[] = [];
  const useVector = opts.vector ?? (embedderAvailable() && isEmbedderReady());
  if (useVector) {
    const raw = await withTimeout(vectorSearch(query, { sources: [MEMORIES_SOURCE], limit: Math.max(opts.limit * 3, 24) }), CONTEXT_VECTOR_TIMEOUT_MS, [] as Ranked[]);
    if (raw.length) {
      const docs = mk2.getKnowledgeDocs(raw.map((r) => r.id));
      const refById = new Map(docs.map((d) => [d.id, d.sourceRef] as const));
      const seen = new Set<string>();
      for (const r of raw) {
        const ref = refById.get(r.id);
        if (!ref || seen.has(ref)) continue;
        seen.add(ref);
        vec.push({ id: ref, score: r.score });
      }
    }
  }
  return fuseRanks([fts, vec]).map((f) => f.id);
}

/** Fits items into `maxChars` (profile counted first); drops from the end of each tier: knowledge, hits, pinned. */
export function fitToBudget(
  profile: string,
  tiers: { pinned: { subject: string; content: string }[]; hits: { subject: string; content: string }[]; knowledge: { subject: string; content: string }[] },
  maxChars = CONTEXT_MAX_CHARS,
): { pinned: number; hits: number; knowledge: number } {
  const cost = (m: { subject: string; content: string }) => m.subject.length + m.content.length + 4;
  const take = { pinned: tiers.pinned.length, hits: tiers.hits.length, knowledge: tiers.knowledge.length };
  const total = () =>
    profile.length +
    tiers.pinned.slice(0, take.pinned).reduce((n, m) => n + cost(m), 0) +
    tiers.hits.slice(0, take.hits).reduce((n, m) => n + cost(m), 0) +
    tiers.knowledge.slice(0, take.knowledge).reduce((n, m) => n + cost(m), 0);
  for (const tier of ["knowledge", "hits", "pinned"] as const) {
    while (total() > maxChars && take[tier] > 0) take[tier]--;
  }
  return take;
}

/**
 * Builds the memory part of `TurnContext`. Never throws: on DB or model
 * trouble it returns whatever it has so the turn still runs.
 */
export async function buildMemoryContext(inputText: string, opts: MemoryContextOptions = {}): Promise<MemoryContext> {
  const profileSummary = truncateProfile(getProfileText(), MEMORY_PROFILE_MAX_CHARS);
  const pinned: Memory[] = [];
  const hits: Memory[] = [];
  const knowledge: KnowledgeSnippet[] = [];
  const seen = new Set<string>();
  const q = (inputText ?? "").trim();
  try {
    for (const m of mk2.listPinnedMemories(opts.pinnedLimit ?? CONTEXT_PINNED_LIMIT)) {
      if (m.archived || seen.has(m.id)) continue;
      seen.add(m.id);
      pinned.push(m);
    }
    if (q) {
      const limit = opts.searchLimit ?? CONTEXT_SEARCH_LIMIT;
      const ranked = await rankMemoriesHybrid(q, { limit: limit + pinned.length, vector: opts.vector });
      const byId = new Map(mk2.getMemoriesByIds(ranked).map((m) => [m.id, m] as const));
      for (const id of ranked) {
        if (hits.length >= limit) break;
        const m = byId.get(id);
        if (!m || m.archived || seen.has(m.id)) continue;
        seen.add(m.id);
        hits.push(m);
      }
      const kLimit = opts.knowledgeLimit ?? CONTEXT_KNOWLEDGE_LIMIT;
      if (kLimit > 0) {
        const sources = mk2
          .knowledgeSourceStats()
          .map((s) => s.source)
          .filter((s) => s !== MEMORIES_SOURCE);
        if (sources.length) {
          const useVector = opts.vector ?? (embedderAvailable() && isEmbedderReady());
          const kh = await withTimeout(hybridSearch(q, { sources, limit: kLimit, vector: useVector }), CONTEXT_VECTOR_TIMEOUT_MS + 500, []);
          for (const h of kh) knowledge.push({ source: h.source, sourceRef: h.sourceRef, title: h.title, snippet: snippet(h.text, CONTEXT_SNIPPET_CHARS) });
        }
      }
    }
  } catch (e) {
    hostLog("memory", "warn", "buildMemoryContext degraded", { error: e });
  }

  const asItem = (m: Memory) => ({ subject: m.subject, content: m.content });
  const kItems = knowledge.map((k) => ({ subject: `[${k.source}] ${k.title}`.slice(0, 160), content: k.snippet }));
  // Item budget (renderer shows 12 lines): knowledge keeps its slots, hits yield first, pinned never.
  const maxItems = CONTEXT_MAX_ITEMS;
  let kTake = Math.min(kItems.length, Math.max(0, maxItems - pinned.length), opts.knowledgeLimit ?? CONTEXT_KNOWLEDGE_LIMIT);
  let hTake = Math.min(hits.length, Math.max(0, maxItems - pinned.length - kTake));
  const budget = fitToBudget(profileSummary, { pinned: pinned.map(asItem), hits: hits.slice(0, hTake).map(asItem), knowledge: kItems.slice(0, kTake) }, opts.maxChars ?? CONTEXT_MAX_CHARS);
  kTake = budget.knowledge;
  hTake = budget.hits;
  const pTake = budget.pinned;

  const chosenMemories = [...pinned.slice(0, pTake), ...hits.slice(0, hTake)];
  if (opts.touch !== false && chosenMemories.length) {
    try {
      mk2.touchMemoriesUsed(chosenMemories.map((m) => m.id));
    } catch (e) {
      hostLog("memory", "debug", "touchMemoriesUsed failed", { error: e });
    }
  }
  return {
    profileSummary,
    memories: [...chosenMemories.map(asItem), ...kItems.slice(0, kTake)],
    knowledge: knowledge.slice(0, kTake),
  };
}
