import { z } from "zod";
import { PolicyDecision, ToolRisk } from "./approvals";

// Wire shapes for connectors, tools, channels + MCP servers
// (MK2-SPEC §9, §10, §11 `/api/connectors/*`, `/api/channels/*`, `/api/tools`).
// Mirrors the matching @jarvis/core types.

export const ConnectorCategory = z.enum([
  "system",
  "apple",
  "web",
  "data",
  "dev",
  "google",
  "comms",
  "productivity",
  "home",
  "media",
  "health",
  "business",
  "meta",
]);
export type ConnectorCategory = z.infer<typeof ConnectorCategory>;

export const ConnectorRequirement = z.object({
  key: z.string(),
  label: z.string(),
  kind: z.enum(["secret", "setting", "oauth", "permission", "binary"]),
  help: z.string().optional(),
  optional: z.boolean().optional(),
  placeholder: z.string().optional(),
  /** Set on read for secrets: whether a value is stored (value itself never returned). */
  configured: z.boolean().optional(),
});
export type ConnectorRequirement = z.infer<typeof ConnectorRequirement>;

export const ConnectorState = z.enum(["ready", "needs_setup", "unavailable", "error"]);
export type ConnectorState = z.infer<typeof ConnectorState>;

export const ConnectorStatus = z.object({
  state: ConnectorState,
  detail: z.string().optional(),
  missing: z.array(z.string()).optional(),
});
export type ConnectorStatus = z.infer<typeof ConnectorStatus>;

/** A registered tool with its effective policy. */
export const ToolInfo = z.object({
  name: z.string(),
  description: z.string(),
  /** JSON Schema generated from the zod input schema. */
  inputSchema: z.record(z.unknown()),
  risk: ToolRisk,
  connectorId: z.string().optional(),
  hidden: z.boolean().optional(),
  /** Effective policy after defaults + `policy.<toolName>` override. */
  policy: PolicyDecision,
  /** True when the user set an explicit override. */
  policyOverridden: z.boolean().optional(),
});
export type ToolInfo = z.infer<typeof ToolInfo>;

export const ConnectorInfo = z.object({
  id: z.string(),
  name: z.string(),
  category: ConnectorCategory,
  description: z.string(),
  icon: z.string().optional(),
  requirements: z.array(ConnectorRequirement),
  status: ConnectorStatus,
  /** User-granted trust (MCP servers and per-connector toggle). */
  trusted: z.boolean(),
  toolCount: z.number(),
  tools: z.array(ToolInfo).optional(),
  /** True for daemon-state ("host") connectors. */
  host: z.boolean().optional(),
});
export type ConnectorInfo = z.infer<typeof ConnectorInfo>;

export const SelfTestResult = z.object({
  ok: z.boolean(),
  detail: z.string(),
  durationMs: z.number().optional(),
});
export type SelfTestResult = z.infer<typeof SelfTestResult>;

/** `POST /api/connectors/:id/setup` — values keyed by requirement key. */
export const ConnectorSetupRequest = z.object({
  values: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])),
});
export type ConnectorSetupRequest = z.infer<typeof ConnectorSetupRequest>;

export const SetToolPolicyRequest = z.object({
  /** null clears the override (back to the risk default). */
  policy: PolicyDecision.nullable(),
});
export type SetToolPolicyRequest = z.infer<typeof SetToolPolicyRequest>;

// ---- channels ------------------------------------------------------------

export const ChannelCapabilities = z.object({
  markdown: z.enum(["none", "light", "full"]),
  maxLength: z.number(),
  images: z.boolean(),
  inbound: z.boolean(),
});
export type ChannelCapabilities = z.infer<typeof ChannelCapabilities>;

export const ChannelInfo = z.object({
  id: z.string(),
  name: z.string(),
  capabilities: ChannelCapabilities,
  requirements: z.array(ConnectorRequirement),
  status: ConnectorStatus,
  running: z.boolean(),
  allowlist: z.array(z.string()).optional(),
});
export type ChannelInfo = z.infer<typeof ChannelInfo>;

export const PairingStatus = z.enum(["pending", "confirmed", "revoked"]);
export type PairingStatus = z.infer<typeof PairingStatus>;

/** A sender/chat allowlist entry, created when an unknown target says `/start`. */
export const ChannelPairing = z.object({
  id: z.string(),
  channel: z.string(),
  /** Channel-native id: chat id, user id, phone, email. */
  target: z.string(),
  /** 6-digit code shown in the Connectors page to confirm. */
  code: z.string(),
  status: PairingStatus,
  label: z.string().nullable(),
  createdAt: z.number(),
  confirmedAt: z.number().nullable(),
});
export type ChannelPairing = z.infer<typeof ChannelPairing>;

export const ConfirmPairingRequest = z.object({
  code: z.string().regex(/^\d{6}$/, "6-digit code"),
  label: z.string().max(80).optional(),
});
export type ConfirmPairingRequest = z.infer<typeof ConfirmPairingRequest>;

export const CHANNEL_PAIRING_GLOBAL_KIND = "channel_pairing" as const;
export const CONNECTOR_STATUS_GLOBAL_KIND = "connector_status" as const;

// ---- MCP servers ---------------------------------------------------------

export const McpTransport = z.enum(["stdio", "http"]);
export type McpTransport = z.infer<typeof McpTransport>;

export const McpServer = z.object({
  id: z.string(),
  /** Used as the tool prefix: `mcp__<name>__<tool>`. */
  name: z.string(),
  transport: McpTransport,
  command: z.string().nullable(),
  args: z.array(z.string()),
  url: z.string().nullable(),
  /** Env var names → values. Values are returned masked by the API. */
  env: z.record(z.string()),
  /** Untrusted servers' tools are policy `ask`. */
  trusted: z.boolean(),
  enabled: z.boolean(),
  createdAt: z.number(),
});
export type McpServer = z.infer<typeof McpServer>;

export const CreateMcpServerRequest = z
  .object({
    name: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9_-]*$/i, "letters, digits, _ and - only"),
    transport: McpTransport,
    command: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    url: z.string().url().optional(),
    env: z.record(z.string()).default({}),
    trusted: z.boolean().default(false),
    enabled: z.boolean().default(true),
  })
  .refine((s) => (s.transport === "stdio" ? !!s.command : !!s.url), {
    message: "stdio servers need `command`; http servers need `url`",
  });
export type CreateMcpServerRequest = z.infer<typeof CreateMcpServerRequest>;

export const UpdateMcpServerRequest = z.object({
  command: z.string().min(1).nullable().optional(),
  args: z.array(z.string()).optional(),
  url: z.string().url().nullable().optional(),
  env: z.record(z.string()).optional(),
  trusted: z.boolean().optional(),
  enabled: z.boolean().optional(),
});
export type UpdateMcpServerRequest = z.infer<typeof UpdateMcpServerRequest>;
