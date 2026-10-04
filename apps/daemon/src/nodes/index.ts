// Nodes module (hub side; docs/CLOUD-SPEC.md "Node protocol"). Wires the
// NodeRegistry to the live daemon: runtime connector/channel registration,
// inbound → agent, node events → the Pulse event bus, WS globals, and the
// settings mirror (allowlists/owners) pushed to every node. Boot contract
// (mk2/boot.ts): startNodes() / stopNodes() — after `channels`.
import type { InboundMessage } from "@jarvis/core";
import { allowlistKey, ownerKey } from "@jarvis/connectors";
import type { NodeInfo, NodeSettingsPayload } from "@jarvis/shared";
import { VERSION } from "../config";
import * as channels from "../channels";
import * as connectors from "../connectors";
import { emitEvent, hostLog } from "../core/host";
import { sqlite } from "../db/client";
import * as repo from "../db/repo";
import { hub } from "../server/ws";
import { NodeRegistry, type NodeRegistryDeps, type NodeSession, type NodeSocketLike } from "./registry";
import { bearerToken, listNodeTokens, touchNodeToken, verifyNodeToken, type NodeTokenRecord } from "./tokens";

export { NodeRegistry, NodeProxyChannel, hubConnectorId, offlineStatus, unavailableResult, CLOSE_NO_HELLO, CLOSE_BAD_HELLO, CLOSE_REPLACED, CLOSE_TOKEN_REVOKED } from "./registry";
export type { NodeRegistryDeps, NodeSession, NodeSocketLike } from "./registry";
export { bearerToken, generateNodeToken, hashNodeToken, listNodeTokens, mintNodeToken, revokeNodeToken, touchNodeToken, verifyNodeToken, NodeTokenNameTakenError, TOKEN_PATTERN, TOKEN_NAME_PATTERN } from "./tokens";
export type { NodeTokenRecord, TokenSettings } from "./tokens";

const SCOPE = "nodes";

let registry: NodeRegistry | null = null;

/** The live registry, or null before startNodes() / after stopNodes(). */
export function getNodeRegistry(): NodeRegistry | null {
  return registry;
}

/** Keys under `channels.<hubId>.` the hub mirrors to a node (allowlist/owner go in their own fields). */
function mirroredSettingsFor(hubId: string, nodeId: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const prefix = `channels.${hubId}.`;
  const skip = new Set([allowlistKey(hubId), ownerKey(hubId)]);
  try {
    const rows = sqlite.query<{ key: string; value: string | null }, [string]>("SELECT key, value FROM settings WHERE key LIKE ? ESCAPE '\\'").all(`${prefix.replace(/[%_\\]/g, "\\$&")}%`);
    for (const r of rows) {
      if (skip.has(r.key) || r.value === null) continue;
      let v: unknown = r.value;
      try {
        v = JSON.parse(r.value);
      } catch {
        /* legacy plain string */
      }
      if (v === null || v === undefined) continue;
      out[`channels.${nodeId}.${r.key.slice(prefix.length)}`] = v;
    }
  } catch (e) {
    hostLog(SCOPE, "debug", `settings mirror query failed for ${hubId}`, { error: e });
  }
  return out;
}

/** What the hub mirrors to a node for the channels it lent (pairing lives on the hub). */
export function settingsForNodeChannels(list: { hubId: string; nodeId: string }[]): NodeSettingsPayload {
  const allowlists: Record<string, string[]> = {};
  const owners: Record<string, string> = {};
  let settings: Record<string, unknown> = {};
  for (const { hubId, nodeId } of list) {
    const allow = repo.getSetting<unknown>(allowlistKey(hubId), null);
    if (Array.isArray(allow)) allowlists[nodeId] = allow.filter((s): s is string => typeof s === "string" && s.length > 0);
    const owner = repo.getSetting<unknown>(ownerKey(hubId), null);
    if (typeof owner === "string" && owner.trim()) owners[nodeId] = owner.trim();
    settings = { ...settings, ...mirroredSettingsFor(hubId, nodeId) };
  }
  return { allowlists, owners, settings };
}

function buildDeps(): NodeRegistryDeps {
  return {
    hubVersion: VERSION,
    hasHubTool: (name) => connectors.hasTool(name),
    registerConnector: (connector, opts) => connectors.registerRuntimeConnector(connector, opts),
    suspendConnector: (id) => connectors.suspendRuntimeConnector(id),
    unregisterConnector: (id) => connectors.unregisterRuntimeConnector(id),
    refreshConnector: (id) => connectors.refreshRuntimeConnectorStatus(id),
    registerChannel: (channel) => channels.registerRuntimeChannel(channel),
    unregisterChannel: (id) => channels.unregisterRuntimeChannel(id),
    isChannelRunning: (id) => channels.isChannelRunning(id) && !channels.isRuntimeChannel(id),
    dispatchInbound: (m: InboundMessage) => channels.dispatchInbound(m),
    emitEvent: (event, nodeName) => {
      emitEvent({ ...event, source: `${nodeName}/${event.source || "node"}` }, SCOPE);
    },
    broadcast: (kind, data) => {
      try {
        hub.global(kind, data);
      } catch (e) {
        hostLog(SCOPE, "debug", `hub.global(${kind}) failed`, { error: e });
      }
    },
    settingsFor: settingsForNodeChannels,
    log: (level, msg, extra) => hostLog(SCOPE, level, msg, extra),
  };
}

export async function startNodes(): Promise<void> {
  if (registry) return;
  registry = new NodeRegistry(buildDeps());
  hostLog(SCOPE, "info", "node registry ready (/node/ws accepts token-authenticated Macs)");
}

export async function stopNodes(): Promise<void> {
  const r = registry;
  registry = null;
  if (r) await r.stopAll();
}

// ---------------------------------------------------------------------------
// route glue (server/routes/nodes.ts + app.ts)
// ---------------------------------------------------------------------------

export interface NodeAuth {
  tokenId: string;
  tokenName: string;
}

/** `Authorization: Bearer <token>` → the token record (constant-time), or null. Touches lastUsedAt. */
export function authenticateNodeHeader(authorization: string | null | undefined): NodeTokenRecord | null {
  const rec = verifyNodeToken(bearerToken(authorization));
  if (rec) {
    try {
      touchNodeToken(rec.id);
    } catch (e) {
      hostLog(SCOPE, "debug", "touchNodeToken failed", { error: e });
    }
  }
  return rec;
}

/** Called by the `/node/ws` route once the socket is open. */
export function attachNodeSocket(socket: NodeSocketLike, auth: NodeAuth): NodeSession | null {
  if (!registry) return null;
  return registry.attach(socket, auth);
}

export function nodeSocketMessage(session: NodeSession, raw: string): void {
  registry?.onMessage(session, raw);
}

export function nodeSocketClosed(session: NodeSession): void {
  registry?.onClose(session);
}

/** `GET /api/nodes` payload. */
export function listNodes(): { nodes: NodeInfo[]; tokens: ReturnType<typeof listNodeTokens> } {
  const nodes = registry?.list() ?? [];
  const online = registry?.onlineTokenIds() ?? new Set<string>();
  return { nodes, tokens: listNodeTokens(undefined, online) };
}

/** Kick every node connected with a (just revoked) token. */
export function disconnectNodesWithToken(tokenId: string): number {
  return registry?.disconnectToken(tokenId) ?? 0;
}
