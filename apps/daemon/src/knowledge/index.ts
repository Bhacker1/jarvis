// Knowledge module (roadmap 3 — "JARVIS knows you cold"). `startKnowledge` /
// `stopKnowledge` are called by mk2/boot.ts after memory. Scheduling: hourly
// incremental ingest of the cheap sources, nightly full ingest (02:30 local),
// dreaming at 03:30 local, and a background embedding pass every tick.
import { hostLog, trackedSetInterval } from "../core/host";
import { localParts } from "../memory/index";
import { getTimezone } from "../memory/settings";
import { loadEmbedder } from "./embeddings";
import { awaitIngest, embedPending, isIngestRunning, listSources, registerSource, runIngest } from "./ingest";
import { isDreaming, runDream } from "./dream";
import { getLastDreamAt, getLastHourlyAt, getLastNightlyAt, isKnowledgeEnabled, setLastHourlyAt, setLastNightlyAt } from "./settings";
import { defaultSources } from "./sources";

export { knowledgeConnector, KNOWLEDGE_GUIDANCE } from "./connector";
export { chunkText, hashText, normaliseText, snippet, CHUNK_SIZE, CHUNK_OVERLAP } from "./chunk";
export {
  embedTexts,
  embedText,
  embedderStatus,
  embedderAvailable,
  isEmbedderReady,
  loadEmbedder,
  unloadEmbedder,
  setEmbedderForTests,
  cosine,
  normalise,
  EMBED_MODEL_ID,
  EMBED_DIMS,
  type EmbedFn,
} from "./embeddings";
export { hybridSearch, lexicalSearch, vectorSearch, fuseRanks, rankByCosine, RRF_K, type Ranked, type HybridSearchOptions } from "./search";
export {
  registerSource,
  unregisterSource,
  clearSources,
  listSources,
  getSource,
  runIngest,
  ingestSource,
  embedPending,
  awaitIngest,
  isIngestRunning,
  sourceInfos,
  makeIngestContext,
  IngestBusyError,
  UnknownSourceError,
  type RunIngestOptions,
} from "./ingest";
export {
  parseEntityOutput,
  applyEntityCandidates,
  batchChunks,
  extractEntitiesFromChunks,
  extractEntitiesSince,
  lookupEntity,
  ENTITY_SYSTEM,
  ENTITY_JSON_SCHEMA,
  MAX_ENTITY_BATCHES_PER_RUN,
} from "./entities";
export {
  runDream,
  isDreaming,
  planMerges,
  planDecay,
  pairTurns,
  isProtected,
  MERGE_THRESHOLD,
  DECAY_AFTER_MS,
  DECAY_FACTOR,
  ARCHIVE_BELOW,
  BRIEF_SUBJECT_SUFFIX,
  type DreamOptions,
  type MergePlan,
  type DecayPlan,
} from "./dream";
export { defaultSources } from "./sources";
export * from "./types";
export { KNOWLEDGE_SETTING_KEYS, getKnowledgeFolders, getLastDreamAt, getLastHourlyAt, getLastNightlyAt, DEFAULT_FOLDERS } from "./settings";

/** Scheduler tick. */
export const SCHEDULER_TICK_MS = 15 * 60_000;
/** Hourly incremental pass over the cheap sources. */
export const HOURLY_MS = 60 * 60_000;
/** Local hour of the nightly full ingest. */
export const NIGHTLY_INGEST_HOUR = 2;
/** Local hour/minute of the dream (03:30). */
export const DREAM_HOUR = 3;
export const DREAM_MINUTE = 30;
/** First incremental pass after boot (lets the rest of the daemon settle). */
export const BOOT_INGEST_DELAY_MS = 45_000;

let started = false;
let stopTimer: (() => void) | null = null;
let bootTimer: ReturnType<typeof setTimeout> | null = null;

/** Pure: is a once-a-day job at `hour` (local) due, given the last run? */
export function dailyIsDue(nowMs: number, lastAt: number | null, tz: string, hour: number, minute = 0): boolean {
  const now = localParts(nowMs, tz);
  const minuteNow = Number(
    new Intl.DateTimeFormat("en-GB", { timeZone: tz, minute: "2-digit" }).formatToParts(new Date(nowMs)).find((p) => p.type === "minute")?.value ?? "0",
  );
  if (now.hour !== hour || (Number.isFinite(minuteNow) && minuteNow < minute)) return false;
  if (lastAt === null) return true;
  return localParts(lastAt, tz).date !== now.date;
}

/** One scheduler tick: nightly full ingest, dream, else hourly incremental; always an embedding pass. */
export async function runScheduledCheck(nowMs = Date.now()): Promise<"nightly" | "dream" | "hourly" | "idle"> {
  if (!isKnowledgeEnabled()) return "idle";
  const tz = getTimezone();
  let what: "nightly" | "dream" | "hourly" | "idle" = "idle";
  try {
    if (dailyIsDue(nowMs, getLastNightlyAt(), tz, NIGHTLY_INGEST_HOUR) && !isIngestRunning()) {
      setLastNightlyAt(nowMs);
      await runIngest({ incremental: false });
      what = "nightly";
    } else if (dailyIsDue(nowMs, getLastDreamAt(), tz, DREAM_HOUR, DREAM_MINUTE) && !isDreaming()) {
      await runDream({ now: nowMs, reason: "nightly dream" });
      what = "dream";
    } else if (nowMs - (getLastHourlyAt() ?? 0) >= HOURLY_MS && !isIngestRunning()) {
      setLastHourlyAt(nowMs);
      await runIngest({ cheapOnly: true, incremental: true });
      what = "hourly";
    }
  } catch (e) {
    hostLog("knowledge", "debug", "scheduled knowledge work skipped", { error: (e as Error)?.message ?? String(e) });
  }
  try {
    await embedPending();
  } catch {
    /* logged inside */
  }
  return what;
}

export interface StartKnowledgeOptions {
  schedulerTickMs?: number;
  /** Register the built-in sources (default true; tests register fakes). */
  defaultSources?: boolean;
  /** Warm the embedding model in the background (default: outside tests). */
  preloadEmbedder?: boolean;
  /** Run an incremental pass shortly after boot (default: outside tests). */
  bootIngest?: boolean;
}

export async function startKnowledge(opts: StartKnowledgeOptions = {}): Promise<void> {
  if (started) return;
  started = true;
  const isTest = process.env.NODE_ENV === "test";
  if (opts.defaultSources !== false) for (const s of defaultSources) registerSource(s);
  stopTimer = trackedSetInterval("knowledge", () => void runScheduledCheck(), opts.schedulerTickMs ?? SCHEDULER_TICK_MS);
  if (opts.preloadEmbedder ?? !isTest) {
    loadEmbedder().catch(() => undefined); // logged inside; search degrades to FTS
  }
  if (opts.bootIngest ?? !isTest) {
    bootTimer = setTimeout(() => {
      bootTimer = null;
      if (!started || !isKnowledgeEnabled()) return;
      setLastHourlyAt();
      runIngest({ cheapOnly: true, incremental: true })
        .then(() => embedPending())
        .catch((e) => hostLog("knowledge", "debug", "boot ingest skipped", { error: (e as Error)?.message ?? String(e) }));
    }, BOOT_INGEST_DELAY_MS);
    (bootTimer as unknown as { unref?: () => void }).unref?.();
  }
  hostLog("knowledge", "info", "knowledge module started", { sources: listSources().map((s) => s.id) });
}

export async function stopKnowledge(): Promise<void> {
  if (!started) return;
  started = false;
  if (bootTimer) clearTimeout(bootTimer);
  bootTimer = null;
  stopTimer?.();
  stopTimer = null;
  await awaitIngest();
}

export const isKnowledgeStarted = () => started;
