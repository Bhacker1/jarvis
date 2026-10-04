// Hybrid retrieval over knowledge chunks: FTS5 bm25 ∪ cosine over the stored
// vectors (≤ 50k rows scanned in TS), fused with reciprocal-rank fusion.
import { hostLog } from "../core/host";
import * as mk2 from "../db/repo-mk2";
import { cosine, embedText, embedderAvailable } from "./embeddings";
import type { KnowledgeHit } from "./types";

/** RRF constant; 60 is the standard choice (Cormack et al.). */
export const RRF_K = 60;
/** Candidates each ranker contributes before fusion. */
export const CANDIDATES_PER_RANKER = 40;
/** Hard cap on vectors scanned per query. */
export const VECTOR_SCAN_LIMIT = 50_000;

export interface Ranked {
  id: string;
  score: number;
}

/**
 * Reciprocal-rank fusion: score(d) = Σ_lists 1 / (k + rank_d). Items found by
 * several rankers float up; ties break on the better raw rank. Pure.
 */
export function fuseRanks(lists: Ranked[][], k = RRF_K): { id: string; score: number; lists: number[] }[] {
  const acc = new Map<string, { score: number; lists: number[]; bestRank: number }>();
  lists.forEach((list, li) => {
    list.forEach((item, rank) => {
      const cur = acc.get(item.id) ?? { score: 0, lists: [], bestRank: Number.POSITIVE_INFINITY };
      cur.score += 1 / (k + rank + 1);
      cur.lists.push(li);
      cur.bestRank = Math.min(cur.bestRank, rank);
      acc.set(item.id, cur);
    });
  });
  return [...acc.entries()]
    .map(([id, v]) => ({ id, score: v.score, lists: v.lists, bestRank: v.bestRank }))
    .sort((a, b) => b.score - a.score || a.bestRank - b.bestRank || a.id.localeCompare(b.id))
    .map(({ id, score, lists: ls }) => ({ id, score, lists: ls }));
}

/** Top-`limit` vectors by cosine to `query`. Pure; `rows` come from the DB. */
export function rankByCosine(query: Float32Array, rows: { id: string; embedding: Float32Array }[], limit: number, minScore = 0.15): Ranked[] {
  const scored: Ranked[] = [];
  for (const r of rows) {
    const s = cosine(query, r.embedding);
    if (s >= minScore) scored.push({ id: r.id, score: s });
  }
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return scored.slice(0, limit);
}

export interface HybridSearchOptions {
  sources?: string[];
  limit?: number;
  /** Skip the vector ranker (tests / embedder unavailable). */
  vector?: boolean;
  /** Pre-computed query vector (saves a model call when the caller has one). */
  queryVector?: Float32Array | null;
}

/** Vector ranker alone (ids + cosine). Empty when no embedder is available. */
export async function vectorSearch(query: string, opts: HybridSearchOptions = {}): Promise<Ranked[]> {
  if (opts.vector === false || !embedderAvailable()) return [];
  try {
    const rows = mk2.listKnowledgeEmbeddings({ sources: opts.sources, limit: VECTOR_SCAN_LIMIT });
    if (rows.length === 0) return [];
    const qv = opts.queryVector ?? (await embedText(query));
    return rankByCosine(qv, rows, Math.max(opts.limit ?? 8, CANDIDATES_PER_RANKER));
  } catch (e) {
    hostLog("knowledge", "debug", "vector search skipped", { error: (e as Error)?.message ?? String(e) });
    return [];
  }
}

/** FTS ranker alone (ids + bm25). */
export function lexicalSearch(query: string, opts: HybridSearchOptions = {}): Ranked[] {
  try {
    return mk2.searchKnowledgeFts(query, { sources: opts.sources, limit: Math.max(opts.limit ?? 8, CANDIDATES_PER_RANKER) }).map((h) => ({ id: h.doc.id, score: h.score }));
  } catch (e) {
    hostLog("knowledge", "debug", "lexical search failed", { error: (e as Error)?.message ?? String(e) });
    return [];
  }
}

/**
 * Hybrid search: FTS ∪ vector, RRF-fused, one hit per (source, sourceRef) so a
 * long document does not fill the page with its own chunks.
 */
export async function hybridSearch(query: string, opts: HybridSearchOptions = {}): Promise<KnowledgeHit[]> {
  const q = (query ?? "").trim();
  const limit = Math.min(Math.max(opts.limit ?? 8, 1), 100);
  if (!q) return [];
  const fts = lexicalSearch(q, opts);
  const vec = await vectorSearch(q, opts);
  const fused = fuseRanks([fts, vec]);
  if (fused.length === 0) return [];
  const docs = new Map(mk2.getKnowledgeDocs(fused.slice(0, limit * 4).map((f) => f.id)).map((d) => [d.id, d] as const));
  const seenDoc = new Set<string>();
  const out: KnowledgeHit[] = [];
  for (const f of fused) {
    const d = docs.get(f.id);
    if (!d) continue;
    const key = `${d.source}\u0000${d.sourceRef}`;
    if (seenDoc.has(key)) continue;
    seenDoc.add(key);
    out.push({
      id: d.id,
      source: d.source,
      sourceRef: d.sourceRef,
      title: d.title,
      text: d.text,
      chunkIndex: d.chunkIndex,
      updatedAt: d.updatedAt,
      score: f.score,
      via: f.lists.map((li) => (li === 0 ? "fts" : "vector")) as ("fts" | "vector")[],
    });
    if (out.length >= limit) break;
  }
  return out;
}
