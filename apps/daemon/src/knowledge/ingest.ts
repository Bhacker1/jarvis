// Ingest runner: walks every registered KnowledgeSource (or one), hashes +
// chunks each document idempotently, then embeds the chunks that still lack
// a vector and hands new chunks to the entity extractor. One run at a time.
import { hostLog } from "../core/host";
import * as mk2 from "../db/repo-mk2";
import { chunkText, hashText, normaliseText } from "./chunk";
import { embedTexts, embedderAvailable } from "./embeddings";
import { extractEntitiesFromChunks } from "./entities";
import { getLastIngest, setLastIngest } from "./settings";
import type { IngestContext, IngestDoc, IngestRunResult, KnowledgeSource, KnowledgeSourceInfo, SourceIngestStats } from "./types";

const SCOPE = "knowledge";
/** Chunks embedded per `embedPending()` call (≈ 1 s per 64 on an M-series CPU). */
export const EMBED_PER_PASS = 512;

/** Changed documents handed to the entity extractor per run (more than this → the oldest are left for the dream). */
export const ENTITY_REFS_PER_RUN = 400;

const sources = new Map<string, KnowledgeSource>();
let running: Promise<IngestRunResult> | null = null;
let runningSources = new Set<string>();

export function registerSource(src: KnowledgeSource): void {
  sources.set(src.id, src);
}

export function unregisterSource(id: string): boolean {
  return sources.delete(id);
}

export function clearSources(): void {
  sources.clear();
}

export function listSources(): KnowledgeSource[] {
  return [...sources.values()];
}

export function getSource(id: string): KnowledgeSource | null {
  return sources.get(id) ?? null;
}

export const isIngestRunning = () => running !== null;

export class IngestBusyError extends Error {
  readonly status = 409 as const;
  constructor() {
    super("an ingest run is already in progress");
    this.name = "IngestBusyError";
  }
}

export class UnknownSourceError extends Error {
  readonly status = 404 as const;
  constructor(id: string) {
    super(`unknown knowledge source "${id}"`);
    this.name = "UnknownSourceError";
  }
}

/**
 * Builds the per-source context: hashing, chunking and the idempotent upsert.
 * `onChanged` is told every document whose chunks were (re)written — `updated_at`
 * carries the SOURCE's date (email date, file mtime), so "what did this run
 * change" must be tracked here rather than by timestamp.
 */
export function makeIngestContext(source: string, stats: SourceIngestStats, signal?: AbortSignal, onChanged?: (sourceRef: string) => void): IngestContext {
  return {
    signal,
    log: (level, msg, extra) => hostLog(`${SCOPE}:${source}`, level, msg, extra),
    existingRefs: () => mk2.listKnowledgeRefs(source),
    remove: (sourceRef) => {
      stats.removed += mk2.deleteKnowledgeDoc(source, sourceRef) > 0 ? 1 : 0;
    },
    upsert: (doc: IngestDoc) => {
      const text = normaliseText(doc.text ?? "");
      const title = (doc.title ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
      if (!text || !doc.sourceRef) {
        stats.skipped++;
        return "skipped";
      }
      const hash = hashText(`${title}\n${text}`);
      const prev = mk2.getKnowledgeHash(source, doc.sourceRef);
      if (prev === hash) {
        stats.unchanged++;
        return "unchanged";
      }
      const chunks = chunkText(text);
      mk2.replaceKnowledgeDoc({ source, sourceRef: doc.sourceRef, title, hash, updatedAt: doc.updatedAt }, chunks.map((t) => ({ text: t })));
      stats.chunks += chunks.length;
      onChanged?.(doc.sourceRef);
      if (prev === null) {
        stats.inserted++;
        return "inserted";
      }
      stats.updated++;
      return "updated";
    },
  };
}

function freshStats(source: string, incremental: boolean): SourceIngestStats {
  const t = Date.now();
  return { source, startedAt: t, finishedAt: t, inserted: 0, updated: 0, unchanged: 0, skipped: 0, removed: 0, chunks: 0, error: null, incremental };
}

/** Runs one source end to end (status gate → ingest → stats persisted). Never throws. */
export async function ingestSource(src: KnowledgeSource, opts: { incremental?: boolean; signal?: AbortSignal; onChanged?: (sourceRef: string) => void } = {}): Promise<SourceIngestStats> {
  const incremental = opts.incremental ?? false;
  const stats = freshStats(src.id, incremental);
  runningSources.add(src.id);
  try {
    const st = await src.status();
    if (st.state !== "ready") {
      stats.error = `${st.state}${st.detail ? `: ${st.detail}` : ""}`;
      return stats;
    }
    const since = incremental ? (getLastIngest(src.id)?.finishedAt ?? undefined) : undefined;
    await src.ingest(makeIngestContext(src.id, stats, opts.signal, opts.onChanged), since);
  } catch (e) {
    stats.error = (e as Error)?.message ?? String(e);
    hostLog(SCOPE, "warn", `ingest of ${src.id} failed`, { error: stats.error });
  } finally {
    runningSources.delete(src.id);
    stats.finishedAt = Date.now();
    // Only a successful pass moves the incremental cursor; a failed one keeps the old window.
    if (!stats.error || !incremental) setLastIngest(stats.error && getLastIngest(src.id) ? { ...getLastIngest(src.id)!, error: stats.error } : stats);
    hostLog(SCOPE, stats.inserted || stats.updated || stats.error ? "info" : "debug", `ingest ${src.id}: +${stats.inserted} ~${stats.updated} =${stats.unchanged} -${stats.removed} (${stats.chunks} chunks)${stats.error ? ` error: ${stats.error}` : ""}`);
  }
  return stats;
}

/** Embeds up to `max` chunks that have no vector yet. Returns how many were embedded. */
export async function embedPending(max = EMBED_PER_PASS, sourcesFilter?: string[]): Promise<number> {
  if (!embedderAvailable()) return 0;
  let done = 0;
  while (done < max) {
    const rows = mk2.listKnowledgeDocsMissingEmbedding(Math.min(64, max - done), sourcesFilter);
    if (rows.length === 0) break;
    let vectors: Float32Array[];
    try {
      vectors = await embedTexts(rows.map((r) => `${r.title}\n${r.text}`));
    } catch (e) {
      hostLog(SCOPE, "warn", "embedding pass failed; will retry on the next tick", { error: (e as Error)?.message ?? String(e) });
      break;
    }
    mk2.setKnowledgeEmbeddings(rows.map((r, i) => ({ id: r.id, embedding: vectors[i]! })));
    done += rows.length;
  }
  return done;
}

export interface RunIngestOptions {
  /** One source id; default: all registered. */
  source?: string;
  /** Only sources flagged `cheap` (the hourly pass). */
  cheapOnly?: boolean;
  incremental?: boolean;
  /** Skip embedding / entity extraction after ingest (tests). */
  postProcess?: boolean;
  signal?: AbortSignal;
}

/**
 * Ingest run. Rejects with IngestBusyError when another run is in flight so
 * two schedulers (or the user double-clicking "Ingest now") never overlap.
 */
export function runIngest(opts: RunIngestOptions = {}): Promise<IngestRunResult> {
  if (running) return Promise.reject(new IngestBusyError());
  if (opts.source && !sources.has(opts.source)) return Promise.reject(new UnknownSourceError(opts.source));
  const startedAt = Date.now();
  running = (async () => {
    const targets = (opts.source ? [sources.get(opts.source)!] : listSources()).filter((s) => !opts.cheapOnly || s.cheap);
    const results: SourceIngestStats[] = [];
    const changed: { source: string; sourceRef: string }[] = [];
    for (const src of targets) {
      if (opts.signal?.aborted) break;
      results.push(
        await ingestSource(src, {
          incremental: opts.incremental,
          signal: opts.signal,
          onChanged: (sourceRef) => {
            if (changed.length < ENTITY_REFS_PER_RUN) changed.push({ source: src.id, sourceRef });
          },
        }),
      );
    }
    let embedded = 0;
    let entitiesUpserted = 0;
    let relationsUpserted = 0;
    if (opts.postProcess !== false) {
      embedded = await embedPending();
      try {
        const rows = changed.flatMap((c) => mk2.listKnowledgeDocsBySourceRef(c.source, c.sourceRef));
        const r = await extractEntitiesFromChunks(rows, { signal: opts.signal });
        entitiesUpserted = r.entities;
        relationsUpserted = r.relations;
      } catch (e) {
        hostLog(SCOPE, "warn", "entity extraction after ingest failed", { error: (e as Error)?.message ?? String(e) });
      }
    }
    return { startedAt, finishedAt: Date.now(), sources: results, embedded, entitiesUpserted, relationsUpserted };
  })().finally(() => {
    running = null;
  });
  return running;
}

/** Waits for an in-flight run (tests / shutdown). */
export async function awaitIngest(): Promise<void> {
  if (running) await running.catch(() => undefined);
}

/** UI rows: every registered source with status, counts and last-ingest stats. */
export async function sourceInfos(): Promise<KnowledgeSourceInfo[]> {
  const stats = new Map(mk2.knowledgeSourceStats().map((s) => [s.source, s] as const));
  const out: KnowledgeSourceInfo[] = [];
  for (const src of listSources()) {
    let status: KnowledgeSourceInfo["status"];
    try {
      status = await src.status();
    } catch (e) {
      status = { state: "error", detail: (e as Error)?.message ?? String(e) };
    }
    const st = stats.get(src.id);
    const last = getLastIngest(src.id);
    out.push({
      id: src.id,
      label: src.label,
      cheap: src.cheap,
      status,
      docs: st?.docs ?? 0,
      chunks: st?.chunks ?? 0,
      embedded: st?.embedded ?? 0,
      lastIngestAt: last?.finishedAt ?? null,
      lastIngest: last,
      running: runningSources.has(src.id),
    });
  }
  return out;
}
