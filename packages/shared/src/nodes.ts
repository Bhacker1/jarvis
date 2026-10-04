import { z } from "zod";
import { Actor, ToolRisk } from "./approvals";
import { ChannelCapabilities, ConnectorCategory, ConnectorRequirement, ConnectorStatus } from "./connectors";
import { EventUrgency } from "./pulse";

// Wire shapes for the hub ⇄ Mac-node protocol (docs/CLOUD-SPEC.md "Node
// protocol"). The node (JARVIS_MODE=node) connects OUT to the hub's `/node/ws`
// with `Authorization: Bearer <token>`, announces its connectors/tools/channels
// in `hello`, and the hub proxies tool calls + channel sends over the socket.
// Every message is one JSON object with a `type` discriminator.

export const NODE_GLOBAL_KIND = "node" as const;
export const NODE_TOKEN_PREFIX = "jnt_" as const;
/** Settings key holding the hashed node tokens on the hub. */
export const NODE_TOKENS_SETTING = "nodes.tokens" as const;

// ---- tool results (mirrors core ToolResult) --------------------------------

export const NodeToolResultContent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("image"), mediaType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]), dataBase64: z.string() }),
  z.object({ type: z.literal("json"), value: z.unknown() }),
]);
export type NodeToolResultContent = z.infer<typeof NodeToolResultContent>;

export const NodeToolResult = z.object({
  content: z.array(NodeToolResultContent),
  isError: z.boolean().optional(),
  summary: z.string().optional(),
});
export type NodeToolResult = z.infer<typeof NodeToolResult>;

// ---- channel messages (mirror core InboundMessage / OutboundMessage) ------

export const NodeInboundMessage = z.object({
  channel: z.string(),
  senderId: z.string(),
  senderName: z.string().optional(),
  text: z.string(),
  attachments: z.array(z.object({ name: z.string(), mediaType: z.string(), dataBase64: z.string().optional(), url: z.string().optional() })).optional(),
  threadKey: z.string().optional(),
  canApprove: z.boolean().optional(),
});
export type NodeInboundMessage = z.infer<typeof NodeInboundMessage>;

export const NodeOutboundMessage = z.object({
  text: z.string(),
  images: z.array(z.object({ mediaType: z.string(), dataBase64: z.string() })).optional(),
  urgency: EventUrgency.optional(),
  replyTo: NodeInboundMessage.optional(),
});
export type NodeOutboundMessage = z.infer<typeof NodeOutboundMessage>;

export const NodeEventInput = z.object({
  type: z.string(),
  title: z.string(),
  data: z.record(z.unknown()).optional(),
  source: z.string(),
  urgency: EventUrgency.optional(),
  fingerprint: z.string().optional(),
});
export type NodeEventInput = z.infer<typeof NodeEventInput>;

// ---- hello payload ----------------------------------------------------------

/** ProviderToolSpec + the registry fields the hub needs to re-register the tool. */
export const NodeToolSpec = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  description: z.string(),
  /** JSON Schema (type: object). */
  inputSchema: z.record(z.unknown()),
  strict: z.boolean().optional(),
  risk: ToolRisk,
  connectorId: z.string(),
  hidden: z.boolean().optional(),
});
export type NodeToolSpec = z.infer<typeof NodeToolSpec>;

export const NodeConnectorInfo = z.object({
  id: z.string(),
  name: z.string(),
  category: ConnectorCategory,
  description: z.string(),
  icon: z.string().optional(),
  requirements: z.array(ConnectorRequirement),
  status: ConnectorStatus,
  guidance: z.string().optional(),
});
export type NodeConnectorInfo = z.infer<typeof NodeConnectorInfo>;

export const NodeChannelInfo = z.object({
  id: z.string(),
  name: z.string(),
  capabilities: ChannelCapabilities,
  requirements: z.array(ConnectorRequirement),
  status: ConnectorStatus,
  running: z.boolean(),
});
export type NodeChannelInfo = z.infer<typeof NodeChannelInfo>;

export const NodeStatusPayload = z.object({
  connectors: z.array(z.object({ id: z.string(), status: ConnectorStatus })),
  channels: z.array(z.object({ id: z.string(), status: ConnectorStatus, running: z.boolean() })),
});
export type NodeStatusPayload = z.infer<typeof NodeStatusPayload>;

export const NodeHello = z.object({
  type: z.literal("hello"),
  /** Node name, e.g. "macbook" (lowercase, [a-z0-9_-]). */
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  version: z.string(),
  platform: z.string(),
  tools: z.array(NodeToolSpec),
  connectors: z.array(NodeConnectorInfo),
  channels: z.array(NodeChannelInfo),
});
export type NodeHello = z.infer<typeof NodeHello>;

// ---- node → hub ---------------------------------------------------------------

export const NodeToHubMessage = z.discriminatedUnion("type", [
  NodeHello,
  z.object({ type: z.literal("result"), callId: z.string(), result: NodeToolResult }),
  z.object({ type: z.literal("inbound"), channel: z.string(), message: NodeInboundMessage }),
  /** Outcome of a hub `send`. */
  z.object({ type: z.literal("sent"), id: z.string(), ok: z.boolean(), error: z.string().optional() }),
  z.object({ type: z.literal("status"), ...NodeStatusPayload.shape }),
  z.object({ type: z.literal("event"), event: NodeEventInput }),
  z.object({ type: z.literal("pong"), at: z.number().optional() }),
]);
export type NodeToHubMessage = z.infer<typeof NodeToHubMessage>;

// ---- hub → node ---------------------------------------------------------------

export const NodeSettingsPayload = z.object({
  /** Channel id → allowlisted targets, mirrored from the hub so iMessage pairing lives in one place. */
  allowlists: z.record(z.array(z.string())).default({}),
  /** Channel id → the owner's default target. */
  owners: z.record(z.string()).default({}),
  /** Arbitrary extra settings the hub wants mirrored (e.g. `channels.imessage.inbound`). */
  settings: z.record(z.unknown()).default({}),
});
export type NodeSettingsPayload = z.infer<typeof NodeSettingsPayload>;

export const HubToNodeMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello_ack"),
    name: z.string(),
    hubVersion: z.string(),
    registered: z.object({ connectors: z.number(), tools: z.number(), channels: z.number() }),
    /** Tool name on the node → tool name on the hub (suffixed when a hub tool clashed). */
    toolNames: z.record(z.string()),
  }),
  z.object({
    type: z.literal("call"),
    callId: z.string(),
    /** The node-side tool name. */
    name: z.string(),
    input: z.unknown(),
    actor: Actor,
    channel: z.string().optional(),
    timeoutMs: z.number().optional(),
  }),
  z.object({ type: z.literal("cancel"), callId: z.string() }),
  z.object({ type: z.literal("send"), id: z.string(), channel: z.string(), target: z.string().optional(), msg: NodeOutboundMessage }),
  z.object({ type: z.literal("settings"), ...NodeSettingsPayload.shape }),
  z.object({ type: z.literal("ping"), at: z.number() }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);
export type HubToNodeMessage = z.infer<typeof HubToNodeMessage>;

// ---- REST (`/api/nodes`) --------------------------------------------------------

export const NodeConnectorSummary = z.object({
  /** Connector id on the node (e.g. "shell"). */
  id: z.string(),
  /** Connector id on the hub (`node_<nodeName>_<id>`). */
  hubId: z.string(),
  name: z.string(),
  category: ConnectorCategory,
  state: ConnectorStatus.shape.state,
  detail: z.string().optional(),
  toolCount: z.number(),
});
export type NodeConnectorSummary = z.infer<typeof NodeConnectorSummary>;

export const NodeInfo = z.object({
  name: z.string(),
  online: z.boolean(),
  version: z.string().optional(),
  platform: z.string().optional(),
  tokenId: z.string().optional(),
  tokenName: z.string().optional(),
  connectedAt: z.number().nullable(),
  lastSeen: z.number().nullable(),
  connectors: z.array(NodeConnectorSummary),
  /** Hub-side tool names lent by this node. */
  tools: z.array(z.string()),
  channels: z.array(z.object({ id: z.string(), hubId: z.string(), name: z.string() })),
});
export type NodeInfo = z.infer<typeof NodeInfo>;

export const NodeTokenInfo = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
  /** A node is currently connected with this token. */
  online: z.boolean(),
});
export type NodeTokenInfo = z.infer<typeof NodeTokenInfo>;

export const MintNodeTokenRequest = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .regex(/^[a-z][a-z0-9_-]*$/, "lowercase letters, digits, _ and - only; must start with a letter"),
});
export type MintNodeTokenRequest = z.infer<typeof MintNodeTokenRequest>;

/** `POST /api/nodes/tokens` — the plaintext token is returned ONCE. */
export const MintNodeTokenResponse = z.object({
  token: z.string(),
  tokenInfo: NodeTokenInfo,
  /** Exact command for the Mac: `scripts/install-node-launchd.sh` with the env vars filled in. */
  install: z.string(),
  /** The hub URL embedded in `install` (ws(s)://…), as seen from the request. */
  hubUrl: z.string(),
});
export type MintNodeTokenResponse = z.infer<typeof MintNodeTokenResponse>;

export const NodesListResponse = z.object({
  nodes: z.array(NodeInfo),
  tokens: z.array(NodeTokenInfo),
});
export type NodesListResponse = z.infer<typeof NodesListResponse>;
