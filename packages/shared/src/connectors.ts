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

// ---- appended by the connectors module (Wave 2) ---------------------------
// Flat status mirror + event-source rows on ConnectorInfo (MK2-API `/api/connectors`).

export const ConnectorEventSourceInfo = z.object({
  id: z.string(),
  description: z.string(),
  running: z.boolean(),
});
export type ConnectorEventSourceInfo = z.infer<typeof ConnectorEventSourceInfo>;

/** ConnectorInfo as the daemon actually returns it: the zod shape above plus the
 *  flat `state/detail/missing` mirror the API doc lists and the event sources. */
export const ConnectorInfoFull = ConnectorInfo.extend({
  state: ConnectorState,
  detail: z.string().optional(),
  missing: z.array(z.string()).optional(),
  eventSources: z.array(ConnectorEventSourceInfo),
  /** Whether OAuth / connection flows exist for this connector (Google, Spotify). */
  oauth: z.boolean().optional(),
});
export type ConnectorInfoFull = z.infer<typeof ConnectorInfoFull>;

/** `GET /api/connectors/categories` row. */
export const ConnectorCategorySummary = z.object({
  id: ConnectorCategory,
  label: z.string(),
  count: z.number(),
  ready: z.number(),
});
export type ConnectorCategorySummary = z.infer<typeof ConnectorCategorySummary>;

export const SetConnectorTrustRequest = z.object({ trusted: z.boolean() });
export type SetConnectorTrustRequest = z.infer<typeof SetConnectorTrustRequest>;

/** `POST /api/mcp/:id/test` and the discovery block returned by `POST /api/mcp`. */
export const McpTestResult = z.object({
  ok: z.boolean(),
  detail: z.string(),
  tools: z.array(z.object({ name: z.string(), description: z.string(), registryName: z.string().optional() })),
  serverInfo: z.object({ name: z.string().optional(), version: z.string().optional() }).optional(),
  durationMs: z.number().optional(),
});
export type McpTestResult = z.infer<typeof McpTestResult>;

/** `GET /api/mcp` row: the stored server (env masked) + live connector state. */
export const McpServerInfo = McpServer.extend({
  connectorId: z.string().nullable(),
  state: ConnectorState.nullable(),
  detail: z.string().optional(),
  toolCount: z.number(),
  toolNames: z.array(z.string()).optional(),
});
export type McpServerInfo = z.infer<typeof McpServerInfo>;

/** `GET /oauth/status` row. */
export const OAuthConnectorStatus = z.object({
  id: z.string(),
  name: z.string(),
  connected: z.boolean(),
  state: ConnectorState,
  detail: z.string().optional(),
  /** Where to send the user to start the flow (relative URL or tool name). */
  startHint: z.string().optional(),
  callbackUrl: z.string().optional(),
});
export type OAuthConnectorStatus = z.infer<typeof OAuthConnectorStatus>;

// ---- appended by the channels module (Wave 2) -----------------------------
// `GET /api/channels` rows as the daemon returns them (MK2-API `/api/channels`):
// the zod `ChannelInfo` above plus the flat state mirror, pending pairing codes
// and allowlist entries with their display names. Requirement VALUES are never
// returned — only `configured` flags.

export const ChannelPendingPairing = z.object({
  /** Channel-native sender id (chat id, user id, phone, email). */
  target: z.string(),
  /** 6-digit code the user confirms in the Connectors page. */
  code: z.string(),
  /** When the code was issued (epoch ms). */
  ts: z.number(),
  name: z.string().optional(),
  expiresAt: z.number().optional(),
});
export type ChannelPendingPairing = z.infer<typeof ChannelPendingPairing>;

export const ChannelAllowlistEntry = z.object({
  target: z.string(),
  name: z.string().optional(),
});
export type ChannelAllowlistEntry = z.infer<typeof ChannelAllowlistEntry>;

export const ChannelInfoFull = ChannelInfo.extend({
  state: ConnectorState,
  detail: z.string().optional(),
  missing: z.array(z.string()).optional(),
  /** True for channels implemented in the daemon (web, email, push). */
  host: z.boolean(),
  /** `allowlist` (string[]) stays for compatibility; this adds display names. */
  allowlistEntries: z.array(ChannelAllowlistEntry),
  pending: z.array(ChannelPendingPairing),
});
export type ChannelInfoFull = z.infer<typeof ChannelInfoFull>;

/** `POST /api/channels/:id/pairings/confirm` result. */
export const ConfirmPairingResult = z.object({
  ok: z.literal(true),
  target: z.string(),
  name: z.string().optional(),
});
export type ConfirmPairingResult = z.infer<typeof ConfirmPairingResult>;

/** `POST /api/channels/:id/allowlist` — allowlist a target directly (owner's own number/address). */
export const AddAllowlistRequest = z.object({
  target: z.string().min(1).max(200),
  name: z.string().max(80).optional(),
});
export type AddAllowlistRequest = z.infer<typeof AddAllowlistRequest>;

/** `POST /api/channels/:id/test` body + result. */
export const ChannelTestRequest = z.object({
  text: z.string().max(4000).optional(),
  /** Optional explicit allowlisted target; default = the owner's default target. */
  target: z.string().max(200).optional(),
});
export type ChannelTestRequest = z.infer<typeof ChannelTestRequest>;

export const ChannelTestResult = z.object({
  ok: z.boolean(),
  detail: z.string(),
  durationMs: z.number().optional(),
});
export type ChannelTestResult = z.infer<typeof ChannelTestResult>;

/** `POST /api/channels/:id/broadcast` / internal broadcast() result. */
export const BroadcastResult = z.object({
  delivered: z.array(z.string()),
  failed: z.array(z.object({ channel: z.string(), error: z.string() })),
});
export type BroadcastResult = z.infer<typeof BroadcastResult>;
