import { z } from "zod";

// Wire shapes for Protocols — crafted solutions (MK2-SPEC §8, `/api/protocols/*`).

export const ProtocolKind = z.enum(["toolchain", "script"]);
export type ProtocolKind = z.infer<typeof ProtocolKind>;

export const ProtocolPolicy = z.enum(["ask", "auto"]);
export type ProtocolPolicy = z.infer<typeof ProtocolPolicy>;

export const ProtocolStatus = z.enum(["draft", "active", "paused", "archived"]);
export type ProtocolStatus = z.infer<typeof ProtocolStatus>;

export const ProtocolCreatedBy = z.enum(["agent", "user"]);
export type ProtocolCreatedBy = z.infer<typeof ProtocolCreatedBy>;

/** A tool step. `input` values may use `{{steps.<id>.output}}`, `{{event.*}}`, `{{now}}`. */
export const ProtocolToolStep = z.object({
  id: z.string().min(1),
  tool: z.string().min(1),
  input: z.record(z.unknown()).default({}),
  onError: z.enum(["stop", "continue"]).default("stop"),
  /** Shown in the debrief card. */
  note: z.string().optional(),
  /** Compensating call recorded on the run after this step succeeds; `input` may use `{{output}}` (this step's output) plus the usual scope. */
  undo: z.object({ tool: z.string().min(1), input: z.record(z.unknown()).default({}) }).optional(),
});
export type ProtocolToolStep = z.infer<typeof ProtocolToolStep>;

/** A bounded sub-turn of the agent with the full registry (max 10 tool iterations). */
export const ProtocolAgentStep = z.object({
  id: z.string().min(1),
  agent: z.object({ goal: z.string().min(1), maxIterations: z.number().int().min(1).max(10).optional() }),
  onError: z.enum(["stop", "continue"]).default("stop"),
  note: z.string().optional(),
});
export type ProtocolAgentStep = z.infer<typeof ProtocolAgentStep>;

export const ProtocolStep = z.union([ProtocolToolStep, ProtocolAgentStep]);
export type ProtocolStep = z.infer<typeof ProtocolStep>;

export const ToolchainDefinition = z.object({
  kind: z.literal("toolchain"),
  steps: z.array(ProtocolStep).min(1),
  /** Runner/agent bookkeeping (e.g. `conversationId` of the agent-step thread, `touches`, `riskSummary`). */
  meta: z.record(z.unknown()).optional(),
});
export type ToolchainDefinition = z.infer<typeof ToolchainDefinition>;

export const ScriptDefinition = z.object({
  kind: z.literal("script"),
  /** TypeScript source written to ~/.jarvis2/protocols/<id>/index.ts. */
  source: z.string().min(1),
  /** Default 10 minutes. */
  timeoutMs: z.number().int().min(1000).max(6 * 60 * 60 * 1000).optional(),
  /** Runner/agent bookkeeping (e.g. `touches`, `riskSummary`). */
  meta: z.record(z.unknown()).optional(),
});
export type ScriptDefinition = z.infer<typeof ScriptDefinition>;

export const ProtocolDefinition = z.discriminatedUnion("kind", [ToolchainDefinition, ScriptDefinition]);
export type ProtocolDefinition = z.infer<typeof ProtocolDefinition>;

export const ProtocolTrigger = z.discriminatedUnion("type", [
  z.object({ type: z.literal("manual") }),
  /** 5-field cron expression or an @alias ("@daily", "@hourly"), evaluated in the user's timezone. */
  z.object({ type: z.literal("cron"), expr: z.string().min(1) }),
  /** Fires on bus events; `filter` is matched against `event.data` by shallow equality. */
  z.object({
    type: z.literal("event"),
    eventType: z.string().min(1),
    filter: z.record(z.unknown()).optional(),
  }),
  z.object({ type: z.literal("interval"), everyMs: z.number().int().min(60_000) }),
]);
export type ProtocolTrigger = z.infer<typeof ProtocolTrigger>;

export const Protocol = z.object({
  id: z.string(),
  name: z.string(),
  goal: z.string(),
  kind: ProtocolKind,
  definition: ProtocolDefinition,
  trigger: ProtocolTrigger,
  policy: ProtocolPolicy,
  status: ProtocolStatus,
  createdBy: ProtocolCreatedBy,
  createdAt: z.number(),
  updatedAt: z.number(),
  lastRunAt: z.number().nullable(),
  runCount: z.number(),
  /** Compose + deliver a ≤ 60-word report after each run. */
  report: z.boolean().optional(),
});
export type Protocol = z.infer<typeof Protocol>;

export const CreateProtocolRequest = z.object({
  name: z.string().min(1).max(120),
  goal: z.string().max(2000).default(""),
  definition: ProtocolDefinition,
  trigger: ProtocolTrigger.default({ type: "manual" }),
  policy: ProtocolPolicy.default("ask"),
  status: ProtocolStatus.default("draft"),
  createdBy: ProtocolCreatedBy.default("user"),
  report: z.boolean().optional(),
});
export type CreateProtocolRequest = z.infer<typeof CreateProtocolRequest>;

/**
 * PATCH /api/protocols/:id wire body, exactly what the daemon accepts (strict).
 * `definition` / `trigger` stay `unknown` here because the daemon normalises
 * model-friendly aliases before validating them. Status changes go through
 * POST /:id/status and `createdBy` is immutable, so neither is patchable.
 */
export const UpdateProtocolBody = z
  .object({
    name: z.string().min(1).max(120).optional(),
    goal: z.string().max(2000).optional(),
    kind: ProtocolKind.optional(),
    definition: z.unknown().optional(),
    trigger: z.unknown().optional(),
    policy: ProtocolPolicy.optional(),
    report: z.boolean().optional(),
  })
  .strict();
export type UpdateProtocolBody = z.infer<typeof UpdateProtocolBody>;

/** Typed client view of the PATCH body (same keys as UpdateProtocolBody). */
export const UpdateProtocolRequest = UpdateProtocolBody.extend({
  definition: ProtocolDefinition.optional(),
  trigger: ProtocolTrigger.optional(),
}).strict();
export type UpdateProtocolRequest = z.infer<typeof UpdateProtocolRequest>;

export const ProtocolRunStatus = z.enum(["queued", "running", "succeeded", "failed", "cancelled"]);
export type ProtocolRunStatus = z.infer<typeof ProtocolRunStatus>;

export const ProtocolRunLogEntry = z.object({
  at: z.number(),
  level: z.enum(["debug", "info", "warn", "error"]),
  message: z.string(),
  /** Step id for toolchain runs. */
  step: z.string().optional(),
  data: z.unknown().optional(),
});
export type ProtocolRunLogEntry = z.infer<typeof ProtocolRunLogEntry>;

export const ProtocolRun = z.object({
  id: z.string(),
  protocolId: z.string(),
  status: ProtocolRunStatus,
  /** "manual" | "cron" | "event:<type>" | "interval" | "agent" */
  trigger: z.string(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
  log: z.array(ProtocolRunLogEntry),
  outputText: z.string().nullable(),
  error: z.string().nullable(),
  createdAt: z.number(),
  /** Executed undo plan, newest step first (toolchain steps that declared `undo`). */
  undoPlan: z.array(z.lazy(() => ProtocolUndoStep)).nullable(),
  /** ≤ 60-word report composed after the run (protocol.report). */
  reportText: z.string().nullable(),
});
export type ProtocolRun = z.infer<typeof ProtocolRun>;

/** `POST /api/protocols/:id/dry-run` response: resolved step plan, no execution. */
export const ProtocolDryRun = z.object({
  protocolId: z.string(),
  steps: z.array(
    z.object({
      id: z.string(),
      tool: z.string().optional(),
      agentGoal: z.string().optional(),
      resolvedInput: z.unknown(),
      risk: z.string().optional(),
      policy: z.string().optional(),
      /** Step-level onError setting (stop|continue). */
      onError: z.string().optional(),
      /** Compensating call that would be recorded for rollback. */
      undo: z.object({ tool: z.string(), input: z.unknown() }).optional(),
    }),
  ),
  /** Script protocols: the source that would run (no execution) + its timeout. */
  script: z.string().optional(),
  timeoutMs: z.number().optional(),
});
export type ProtocolDryRun = z.infer<typeof ProtocolDryRun>;

/** WS `global` kind for run state changes. */
export const PROTOCOL_RUN_GLOBAL_KIND = "protocol_run" as const;

// ---------------------------------------------------------------------------
// roadmap 6: rollback, run reports, capability library
// ---------------------------------------------------------------------------

/** One recorded compensating call on a run (`protocol_runs.undo_json`). */
export const ProtocolUndoStep = z.object({
  step: z.string(),
  tool: z.string(),
  input: z.unknown(),
  /** Set once rollback executed this entry. */
  done: z.boolean().optional(),
  ok: z.boolean().optional(),
  summary: z.string().optional(),
  at: z.number().optional(),
});
export type ProtocolUndoStep = z.infer<typeof ProtocolUndoStep>;

/** `POST /api/protocols/runs/:id/rollback` response. */
export const ProtocolRollbackResult = z.object({
  runId: z.string(),
  executed: z.number(),
  failed: z.number(),
  steps: z.array(ProtocolUndoStep),
});
export type ProtocolRollbackResult = z.infer<typeof ProtocolRollbackResult>;

/** A built-in template from `protocols/library/*.json` (`GET /api/protocols/library`). */
export const CapabilityTemplate = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  goal: z.string().min(1),
  params: z.array(z.object({ key: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/), label: z.string(), default: z.union([z.string(), z.number(), z.boolean()]).optional() })).default([]),
  /** Definition with `{{params.<key>}}` placeholders (rendered at install). */
  definition: z.unknown(),
  trigger: z.unknown().optional(),
  policy: ProtocolPolicy.default("ask"),
  touches: z.array(z.string()).default([]),
  riskSummary: z.string().default(""),
  report: z.boolean().default(false),
});
export type CapabilityTemplate = z.infer<typeof CapabilityTemplate>;

export const InstallCapabilityRequest = z.object({ params: z.record(z.union([z.string(), z.number(), z.boolean()])).optional() });
export type InstallCapabilityRequest = z.infer<typeof InstallCapabilityRequest>;
