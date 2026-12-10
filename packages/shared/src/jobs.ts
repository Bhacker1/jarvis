import { z } from "zod";

/** Lifecycle of a Claude Code orchestration job. */
export const JobStatus = z.enum([
  "queued",
  "running",
  "needs_input",
  "succeeded",
  "failed",
  "cancelled",
]);
export type JobStatus = z.infer<typeof JobStatus>;

/** Maps to the `claude --permission-mode` values. */
export const PermissionMode = z.enum([
  "default",
  "acceptEdits",
  "bypassPermissions",
  "plan",
]);
export type PermissionMode = z.infer<typeof PermissionMode>;

/** Normalized event types streamed over WS and persisted to job_events. */
export const JobEventType = z.enum([
  "system", // claude init / system messages
  "assistant", // assistant text + tool_use blocks
  "tool_use", // a single tool invocation (broken out for the UI)
  "tool_result", // tool result message
  "stream_delta", // partial streaming chunk (optional)
  "progress", // long-running progress tick (e.g. health ingest record count)
  "result", // turn finished (cost / turns / final text)
  "status", // job status transition
  "notification", // human-facing notice (e.g. needs input)
  "error", // engine-level error
]);
export type JobEventType = z.infer<typeof JobEventType>;

export const JobEvent = z.object({
  seq: z.number(), // monotonic per job; used for reconnect replay
  jobId: z.string(),
  type: JobEventType,
  payload: z.any(),
  at: z.number(), // epoch ms
});
export type JobEvent = z.infer<typeof JobEvent>;

export const JobDiffFile = z.object({
  filePath: z.string(),
  changeType: z.string(), // A | M | D | R | C
  additions: z.number(),
  deletions: z.number(),
  patch: z.string().optional(),
});
export type JobDiffFile = z.infer<typeof JobDiffFile>;

/** Where a run is, as far as the daemon's estimator can tell. */
export const JobProgressPhase = z.enum(["queued", "planning", "editing", "verifying", "finishing", "done"]);
export type JobProgressPhase = z.infer<typeof JobProgressPhase>;

/**
 * Live progress estimate for a job. Computed by the daemon when a job is read and
 * never persisted. It is an estimate, not a measurement.
 */
export const JobProgressInfo = z.object({
  /** Whole percent, 0–100. At most 97 while running; 100 only once the job has succeeded. null = unknown. */
  progress: z.number().nullable(),
  /** Estimated seconds until the job finishes (queued: wait + run). null = unknown / not applicable. */
  etaSec: z.number().nullable(),
  progressPhase: JobProgressPhase.nullable(),
  /** Queued jobs: 1-based place in line. */
  queuePosition: z.number().nullable(),
  /** Queued jobs: estimated seconds until it starts. */
  startsInSec: z.number().nullable(),
  /** Succeeded jobs: how long the last turn ran, in seconds. */
  ranSec: z.number().nullable(),
});
export type JobProgressInfo = z.infer<typeof JobProgressInfo>;

/** One entry of the global `job_progress` WS event, whose data is `{ items: JobProgressUpdate[] }`. */
export const JobProgressUpdate = JobProgressInfo.extend({ jobId: z.string() });
export type JobProgressUpdate = z.infer<typeof JobProgressUpdate>;

/** "~6 min", "<1 min", "~1 h 20 min". Deliberately coarse: these are estimates. */
export function formatEta(sec: number): string {
  const s = Number.isFinite(sec) && sec > 0 ? sec : 0;
  if (s < 45) return "<1 min";
  const m = s / 60;
  const r = m < 10 ? Math.max(1, Math.round(m)) : Math.round(m / 5) * 5;
  if (r < 60) return `~${r} min`;
  const h = Math.floor(r / 60);
  const mm = r % 60;
  return mm === 0 ? `~${h} h` : `~${h} h ${mm} min`;
}

export const Job = z.object({
  id: z.string(),
  projectId: z.string(),
  projectName: z.string().nullable().optional(),
  title: z.string(),
  prompt: z.string(),
  status: JobStatus,
  model: z.string().nullable().optional(),
  permissionMode: PermissionMode,
  worktreePath: z.string().nullable().optional(),
  branch: z.string().nullable().optional(),
  baseBranch: z.string().nullable().optional(),
  baseSha: z.string().nullable().optional(),
  sessionId: z.string().nullable().optional(),
  numTurns: z.number().nullable().optional(),
  totalCostUsd: z.number().nullable().optional(),
  error: z.string().nullable().optional(),
  review: z.enum(["approved", "rejected"]).nullable().optional(),
  createdAt: z.number(),
  startedAt: z.number().nullable().optional(),
  finishedAt: z.number().nullable().optional(),
  // Live progress estimate (see JobProgressInfo); absent when not computed.
  ...JobProgressInfo.partial().shape,
});
export type Job = z.infer<typeof Job>;
