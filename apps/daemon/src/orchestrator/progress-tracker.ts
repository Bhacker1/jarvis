// Stateful glue for the progress estimator (./progress): per-job signals fed by
// the engine's event stream, a cached historical prior, and a heartbeat that
// pushes `job_progress` over WS. Everything is in memory; nothing is persisted.
// Must NOT import ./queue, ./engine or ./index (the engine imports this file).
import type { Job, JobEvent, JobProgressInfo, JobProgressUpdate } from "@jarvis/shared";
import { DEFAULT_CONCURRENCY } from "../config";
import * as repo from "../db/repo";
import { hub } from "../server/ws";
import { warn } from "../util/log";
import {
  estimateQueue,
  estimateRunning,
  guardPercent,
  ingest,
  newSignals,
  priorFromDurations,
  signalsFromEvents,
  smoothEta,
  toPercent,
  type TurnSignals,
} from "./progress";

type LiveState = { signals: TurnSignals; eta: { sec: number; at: number } | null; peak: number };

const HEARTBEAT_MS = 5_000;
const MIN_PRIOR_SAMPLE_SEC = 10;
const MAX_PRIOR_SAMPLE_SEC = 6 * 3600; // the started→finished fallback of a job continued a day later is meaningless
const RAN_CACHE_MAX = 1000;
const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

const live = new Map<string, LiveState>();
const ranCache = new Map<string, number | null>();
let priorCache: number | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

const NO_PROGRESS: JobProgressInfo = { progress: null, etaSec: null, progressPhase: null, queuePosition: null, startsInSec: null, ranSec: null };

function rebuild(jobId: string): LiveState {
  return { signals: signalsFromEvents(repo.listJobEvents(jobId, 0)), eta: null, peak: 0 };
}

function priorSec(): number {
  if (priorCache == null) {
    // Real run time of each job's last turn (ranSecFor caches per job, so this is ≤ 50 tail queries once).
    const samples = repo
      .listRecentSucceededJobs(50)
      .map(ranSecFor)
      .filter((s): s is number => s != null && s >= MIN_PRIOR_SAMPLE_SEC && s <= MAX_PRIOR_SAMPLE_SEC);
    priorCache = priorFromDurations(samples);
  }
  return priorCache;
}

function concurrency(): number {
  // Same expression as JobQueue.concurrency in ./queue (not imported: that would be a cycle).
  return Number(repo.getSetting("concurrency", DEFAULT_CONCURRENCY)) || DEFAULT_CONCURRENCY;
}

function syncTimer() {
  if (live.size > 0 && !timer) {
    timer = setInterval(broadcastProgress, HEARTBEAT_MS);
    timer.unref?.();
  } else if (live.size === 0 && timer) {
    clearInterval(timer);
    timer = null;
  }
}

/** Heartbeat tick: push every active job's estimate as a global `job_progress` event (when anyone listens). Never throws. */
export function broadcastProgress() {
  try {
    if (hub.size > 0) {
      const items: JobProgressUpdate[] = [...activeProgress()].map(([jobId, p]) => ({ jobId, ...p }));
      hub.global("job_progress", { items });
    }
    syncTimer();
  } catch (e) {
    warn("progress heartbeat failed", (e as Error).message);
  }
}

/** Called by the engine for every job event. O(1) (one DB rebuild the first time a job is seen mid-run); never throws. */
export function ingestJobEvent(ev: JobEvent): void {
  try {
    const p = (ev.payload && typeof ev.payload === "object" ? ev.payload : {}) as Record<string, unknown>;
    const status = ev.type === "status" ? p.status : undefined;
    const isTurnStart = ev.type === "notification" && p.kind === "turn_start";
    if (typeof status === "string" && TERMINAL.has(status)) {
      live.delete(ev.jobId);
      priorCache = null;
      syncTimer();
      return;
    }
    let st = live.get(ev.jobId);
    if (!st) {
      // `error` events follow a terminal status; don't resurrect state for a finished job.
      if (ev.type === "error") return;
      st = status === "running" || isTurnStart ? { signals: newSignals(), eta: null, peak: 0 } : rebuild(ev.jobId);
      live.set(ev.jobId, st);
    }
    ingest(st.signals, ev);
    if (isTurnStart) {
      st.eta = null;
      st.peak = 0;
    }
    syncTimer();
  } catch (e) {
    warn("progress ingest failed", (e as Error).message);
  }
}

/** Progress for every queued/running job, keyed by job id. */
export function activeProgress(now = Date.now()): Map<string, JobProgressInfo> {
  const out = new Map<string, JobProgressInfo>();
  const active = repo.listActiveJobs();
  const prior = priorSec();
  const runningIds = new Set<string>();
  const runningEtas: number[] = [];
  const queued: Job[] = [];

  for (const job of active) {
    if (job.status !== "running") {
      queued.push(job);
      continue;
    }
    runningIds.add(job.id);
    let st = live.get(job.id);
    if (!st) {
      st = rebuild(job.id);
      live.set(job.id, st);
    }
    const est = estimateRunning(st.signals, now, prior);
    const pct = guardPercent(st.peak, toPercent(est.fraction));
    st.peak = Math.max(st.peak, pct);
    const eta = smoothEta(st.eta, est.etaSec, now);
    st.eta = { sec: eta, at: now };
    const etaSec = Math.round(eta);
    runningEtas.push(etaSec);
    out.set(job.id, { progress: pct, etaSec, progressPhase: pct >= 95 ? "finishing" : est.phase, queuePosition: null, startsInSec: null, ranSec: null });
  }

  const slots = estimateQueue(runningEtas, queued.length, concurrency(), prior);
  queued.forEach((job, i) => {
    const q = slots[i]!;
    out.set(job.id, { progress: 0, etaSec: Math.round(q.etaSec), progressPhase: "queued", queuePosition: q.position, startsInSec: Math.round(q.startsInSec), ranSec: null });
  });

  // Hygiene for crash paths: forget jobs that are no longer running.
  for (const id of live.keys()) if (!runningIds.has(id)) live.delete(id);
  syncTimer();
  return out;
}

/** Real run time of a succeeded job's last turn: the last `result` event's durationMs, else finishedAt − startedAt. */
function ranSecFor(job: Job): number | null {
  const key = `${job.id}:${job.finishedAt}`;
  if (ranCache.has(key)) return ranCache.get(key)!;
  let ran: number | null = null;
  const result = repo.lastJobEvents(job.id, 8).find((e) => e.type === "result");
  const ms = (result?.payload as { durationMs?: unknown } | null | undefined)?.durationMs;
  if (typeof ms === "number" && Number.isFinite(ms)) ran = Math.round(ms / 1000);
  else if (job.finishedAt != null && job.startedAt != null) ran = Math.round((job.finishedAt - job.startedAt) / 1000);
  if (ranCache.size >= RAN_CACHE_MAX) ranCache.clear();
  ranCache.set(key, ran);
  return ran;
}

/**
 * Copies of `jobs` with the six progress fields set. Progress is decoration: on
 * any error it logs and returns the input unchanged rather than break the jobs API.
 */
export function withProgress<T extends Job>(jobs: T[]): T[] {
  try {
    const active = jobs.some((j) => j.status === "queued" || j.status === "running") ? activeProgress() : new Map<string, JobProgressInfo>();
    return jobs.map((j) => {
      if (j.status === "queued" || j.status === "running") return { ...j, ...(active.get(j.id) ?? NO_PROGRESS) };
      if (j.status === "succeeded") return { ...j, progress: 100, etaSec: 0, progressPhase: "done", queuePosition: null, startsInSec: null, ranSec: ranSecFor(j) };
      return { ...j, ...NO_PROGRESS };
    });
  } catch (e) {
    warn("progress estimate failed", (e as Error).message);
    return jobs;
  }
}

/** Tests only: drop all in-memory state and stop the heartbeat. */
export function resetProgressTracker() {
  live.clear();
  ranCache.clear();
  priorCache = null;
  if (timer) clearInterval(timer);
  timer = null;
}
