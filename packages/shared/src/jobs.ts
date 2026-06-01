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
});
export type Job = z.infer<typeof Job>;
