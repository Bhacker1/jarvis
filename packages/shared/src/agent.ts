import { z } from "zod";
import { Approval, ApprovalStatus } from "./approvals";

// Wire shapes for the Mark II agent (MK2-SPEC §4, §11 `/api/agent/*`).

export const ProviderId = z.enum(["anthropic", "claude-cli", "mock", "none"]);
export type ProviderId = z.infer<typeof ProviderId>;

/** Readiness of the active model provider, as reported by `/api/system`. */
export const ProviderInfo = z.object({
  id: ProviderId,
  label: z.string(),
  model: z.string().optional(),
  ready: z.boolean(),
  /** What is missing / why not ready, or the auth source when ready. */
  detail: z.string().optional(),
  /** Why this provider was selected (selectProviderWithReason). */
  reason: z.string().optional(),
});
export type ProviderInfo = z.infer<typeof ProviderInfo>;

/** The id of the single shared conversation every channel continues. */
export const MAIN_CONVERSATION_ID = "main" as const;
/** Dedicated conversation the Pulse engine runs its turns in. */
export const PULSE_CONVERSATION_ID = "pulse" as const;

export const AgentConversation = z.object({
  id: z.string(),
  title: z.string().nullable(),
  /** Channel that created it ("web", "telegram", …) or null for `main`. */
  channelOrigin: z.string().nullable(),
  /** Rolling summary of messages older than the context window. */
  summary: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  /** Populated by list endpoints. */
  messageCount: z.number().optional(),
  lastMessageAt: z.number().nullable().optional(),
});
export type AgentConversation = z.infer<typeof AgentConversation>;

export const AgentRole = z.enum(["user", "assistant"]);
export type AgentRole = z.infer<typeof AgentRole>;

/** A persisted message. `content` is the provider's native block array. */
export const AgentMessage = z.object({
  id: z.string(),
  conversationId: z.string(),
  role: AgentRole,
  content: z.unknown(),
  /** Flattened text for search/UI. */
  text: z.string(),
  model: z.string().nullable(),
  provider: ProviderId.nullable(),
  createdAt: z.number(),
});
export type AgentMessage = z.infer<typeof AgentMessage>;

export const CreateConversationRequest = z.object({
  title: z.string().min(1).max(200).optional(),
  channelOrigin: z.string().optional(),
});
export type CreateConversationRequest = z.infer<typeof CreateConversationRequest>;

export const AgentImageAttachment = z.object({
  mediaType: z.string(),
  dataBase64: z.string(),
});
export type AgentImageAttachment = z.infer<typeof AgentImageAttachment>;

/** `POST /api/agent/:id/message` body → 202 + stream on WS channel `agent:<id>`. */
export const SendAgentMessageRequest = z.object({
  text: z.string().min(1),
  images: z.array(AgentImageAttachment).optional(),
  /** Channel the reply will be rendered on; default "web". */
  channel: z.string().optional(),
});
export type SendAgentMessageRequest = z.infer<typeof SendAgentMessageRequest>;

export const TurnEndStatus = z.enum(["succeeded", "failed", "cancelled", "refused"]);
export type TurnEndStatus = z.infer<typeof TurnEndStatus>;

/** Streamed over WS as `job_event.payload` on channel `agent:<conversationId>`.
 *  Mirrors core `TurnEvent`. */
export const AgentTurnEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("turn_start"), turnId: z.string() }),
  z.object({ type: z.literal("text_delta"), text: z.string() }),
  z.object({ type: z.literal("thinking"), text: z.string() }),
  z.object({ type: z.literal("tool_use_start"), toolUseId: z.string(), name: z.string(), input: z.unknown() }),
  z.object({ type: z.literal("approval_required"), approval: Approval }),
  z.object({ type: z.literal("approval_resolved"), approvalId: z.string(), status: ApprovalStatus }),
  z.object({
    type: z.literal("tool_result"),
    toolUseId: z.string(),
    name: z.string(),
    summary: z.string(),
    isError: z.boolean(),
    durationMs: z.number(),
  }),
  z.object({ type: z.literal("protocol_debrief"), protocolId: z.string() }),
  z.object({
    type: z.literal("usage"),
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheReadTokens: z.number(),
    cacheWriteTokens: z.number(),
    costUsd: z.number().optional(),
  }),
  z.object({ type: z.literal("assistant_message"), text: z.string(), createdAt: z.number().optional() }),
  z.object({ type: z.literal("user_message"), text: z.string(), createdAt: z.number().optional() }),
  z.object({ type: z.literal("error"), message: z.string() }),
  z.object({ type: z.literal("turn_end"), status: TurnEndStatus }),
]);
export type AgentTurnEvent = z.infer<typeof AgentTurnEvent>;

/** WS channel key for a conversation's live stream. */
export const agentChannel = (conversationId: string) => `agent:${conversationId}`;
