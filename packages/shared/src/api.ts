import { z } from "zod";
import { PermissionMode } from "./jobs";
import { ProviderInfo } from "./agent";

export const CreateJobRequest = z.object({
  projectId: z.string(),
  title: z.string().min(1),
  prompt: z.string().min(1),
  model: z.string().optional(),
  permissionMode: PermissionMode.optional(),
});
export type CreateJobRequest = z.infer<typeof CreateJobRequest>;

export const JobInputRequest = z.object({
  text: z.string().min(1),
});
export type JobInputRequest = z.infer<typeof JobInputRequest>;

export const RegisterProjectRequest = z.object({
  path: z.string().min(1),
});
export type RegisterProjectRequest = z.infer<typeof RegisterProjectRequest>;

export const SystemInfo = z.object({
  version: z.string(),
  claudeBin: z.string(),
  claudeOk: z.boolean(),
  apiKeySource: z.string().nullable(),
  freeMemBytes: z.number(),
  totalMemBytes: z.number(),
  concurrency: z.number(),
  runningJobs: z.number(),
  queuedJobs: z.number(),
  tailscaleUrl: z.string().nullable(),
  dataDir: z.string(),
  // ---- Mark II (optional so Mark I clients keep compiling) ----
  /** Active model provider and whether it is usable. */
  provider: ProviderInfo.optional(),
  connectorsReady: z.number().optional(),
  connectorsTotal: z.number().optional(),
  pendingApprovals: z.number().optional(),
  mk2Version: z.string().optional(),
});
export type SystemInfo = z.infer<typeof SystemInfo>;

export const PushSubscriptionPayload = z.object({
  endpoint: z.string(),
  keys: z.object({ p256dh: z.string(), auth: z.string() }),
  deviceLabel: z.string().optional(),
});
export type PushSubscriptionPayload = z.infer<typeof PushSubscriptionPayload>;
