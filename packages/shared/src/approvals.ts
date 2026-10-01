import { z } from "zod";

// Wire shapes for approvals + the tool-call audit log (MK2-SPEC §2, §13).
// These mirror `Approval`, `Actor`, `ToolCallRecord` in @jarvis/core/types.ts
// exactly (field for field) so daemon code can hand core objects straight to
// the UI. @jarvis/shared must not import @jarvis/core, hence the zod copies.

export const ToolRisk = z.enum(["read", "write", "send", "destructive", "shell"]);
export type ToolRisk = z.infer<typeof ToolRisk>;

export const PolicyDecision = z.enum(["auto", "ask", "deny"]);
export type PolicyDecision = z.infer<typeof PolicyDecision>;

/** Who/what asked a tool to run. Mirrors core `Actor`. */
export const Actor = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("agent"), conversationId: z.string(), turnId: z.string() }),
  z.object({ kind: z.literal("pulse"), pulseId: z.string() }),
  z.object({ kind: z.literal("protocol"), protocolId: z.string(), runId: z.string() }),
  z.object({ kind: z.literal("user"), via: z.string() }),
  z.object({ kind: z.literal("system") }),
]);
export type Actor = z.infer<typeof Actor>;

export const ApprovalStatus = z.enum(["pending", "approved", "denied", "expired"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;

export const Approval = z.object({
  id: z.string(),
  /** 4-char human code typed on chat channels ("approve 7K2F"). */
  code: z.string(),
  toolName: z.string(),
  input: z.unknown(),
  /** One-line human description of the effect. */
  effect: z.string(),
  risk: ToolRisk,
  actor: Actor,
  status: ApprovalStatus,
  createdAt: z.number(),
  resolvedAt: z.number().nullable().optional(),
  resolvedVia: z.string().nullable().optional(),
  expiresAt: z.number(),
});
export type Approval = z.infer<typeof Approval>;

export const ResolveApprovalRequest = z.object({
  decision: z.enum(["approve", "deny"]),
  /** Where the decision came from, e.g. "web", "telegram:123". */
  via: z.string().optional(),
});
export type ResolveApprovalRequest = z.infer<typeof ResolveApprovalRequest>;

export const ToolCallDecision = z.union([PolicyDecision, z.enum(["approved", "denied"])]);
export type ToolCallDecision = z.infer<typeof ToolCallDecision>;

/** One audited tool invocation. Mirrors core `ToolCallRecord`. */
export const ToolCallRecord = z.object({
  id: z.string(),
  toolName: z.string(),
  connectorId: z.string().optional(),
  actor: Actor,
  input: z.unknown(),
  outputSummary: z.string(),
  isError: z.boolean(),
  decision: ToolCallDecision,
  approvalId: z.string().nullable().optional(),
  startedAt: z.number(),
  durationMs: z.number(),
});
export type ToolCallRecord = z.infer<typeof ToolCallRecord>;

/** `POST /api/tools/call` body (UI or internal token). */
export const ToolCallRequest = z.object({
  name: z.string().min(1),
  input: z.unknown().optional(),
  /** Channel the result will be rendered on (formatting hint). */
  channel: z.string().optional(),
});
export type ToolCallRequest = z.infer<typeof ToolCallRequest>;

/** WS `global` event kind for approvals (`kind: "approval"`). */
export const APPROVAL_GLOBAL_KIND = "approval" as const;
