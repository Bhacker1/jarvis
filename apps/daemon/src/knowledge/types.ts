// Wire + internal shapes for the knowledge module (roadmap 3). packages/shared
// is owned by another agent, so the Control Center mirrors these in lib/api.ts.
import type { EntityKind, EntityRow, RelationRow, DreamRunRow } from "../db/repo-mk2";

export type { EntityKind, EntityRow, RelationRow, DreamRunRow };

/** One ingestible corpus (gmail, repos, documents, …). */
export interface KnowledgeSource {
  id: string;
  label: string;
  /** Cheap sources are re-ingested hourly (incremental); everything runs in the nightly full pass. */
  cheap: boolean;
  status(): Promise<SourceStatus> | SourceStatus;
  /** Ingest everything (since = undefined) or what changed after `since` (epoch ms). */
  ingest(ctx: IngestContext, since?: number): Promise<void>;
}

export interface SourceStatus {
  state: "ready" | "needs_setup" | "unavailable" | "error";
  detail?: string;
}

/** A whole document as a source sees it; the ingester chunks + hashes it. */
export interface IngestDoc {
  /** Stable id within the source (message id, file path, memory id …). */
  sourceRef: string;
  title: string;
  text: string;
  /** Source-side modification time when known. */
  updatedAt?: number;
}

export interface IngestContext {
  /** Idempotent by (source, sourceRef, hash): unchanged text is a no-op. */
  upsert(doc: IngestDoc): "inserted" | "updated" | "unchanged" | "skipped";
  remove(sourceRef: string): void;
  /** Source_refs currently stored for this source (to prune retired documents). */
  existingRefs(): string[];
  /** Soft budget check: sources stop when the run is cancelled. */
  signal?: AbortSignal;
  log(level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>): void;
}

export interface SourceIngestStats {
  source: string;
  startedAt: number;
  finishedAt: number;
  inserted: number;
  updated: number;
  unchanged: number;
  skipped: number;
  removed: number;
  chunks: number;
  error: string | null;
  /** True for the hourly incremental pass; false for a full pass. */
  incremental: boolean;
}

export interface IngestRunResult {
  startedAt: number;
  finishedAt: number;
  sources: SourceIngestStats[];
  embedded: number;
  entitiesUpserted: number;
  relationsUpserted: number;
}

export interface KnowledgeSourceInfo {
  id: string;
  label: string;
  cheap: boolean;
  status: SourceStatus;
  docs: number;
  chunks: number;
  embedded: number;
  lastIngestAt: number | null;
  lastIngest: SourceIngestStats | null;
  running: boolean;
}

export interface KnowledgeHit {
  id: string;
  source: string;
  sourceRef: string;
  title: string;
  /** Chunk text (trimmed by callers as needed). */
  text: string;
  chunkIndex: number;
  updatedAt: number;
  /** Fused score (reciprocal-rank), higher is better. */
  score: number;
  /** Which rankers contributed. */
  via: ("fts" | "vector")[];
}

export interface EmbedderStatus {
  model: string;
  ready: boolean;
  loading: boolean;
  error: string | null;
  loadMs: number | null;
  dims: number | null;
  cacheDir: string;
}

export interface KnowledgeStats {
  docs: number;
  chunks: number;
  embedded: number;
  entities: number;
  relations: number;
  sources: number;
  lastIngestAt: number | null;
  lastDreamAt: number | null;
  embedder: EmbedderStatus;
  fts: boolean;
}

export interface EntityCandidate {
  kind: EntityKind;
  name: string;
  summary?: string;
  aliases?: string[];
}

export interface RelationCandidate {
  from: string;
  to: string;
  kind: string;
  note?: string;
}

export interface EntityLookupResult {
  entity: EntityRow;
  relations: { relation: RelationRow; other: EntityRow | null }[];
  knowledge: KnowledgeHit[];
  memories: { id: string; kind: string; subject: string; content: string }[];
}

export interface DreamStats {
  conversationsRead: number;
  turnsRead: number;
  eventsRead: number;
  factsInserted: number;
  factsMerged: number;
  memoriesMerged: number;
  memoriesDecayed: number;
  memoriesArchived: number;
  profileRefreshed: boolean;
  briefsWritten: number;
  entitiesTouched: number;
  provider: string | null;
  durationMs: number;
  skipped?: string;
}
