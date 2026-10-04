// Hub-side node registry (docs/CLOUD-SPEC.md "Node protocol", hub half).
// Tracks every connected node socket; on `hello` it registers one hub Connector
// per node connector (`node_<nodeName>_<connectorId>`, category preserved, detail
// "via <nodeName>") whose tools proxy over the socket — tool names are kept
// unless a hub tool already has the name, in which case the node's becomes
// `<name>__<nodeName>` and the connector guidance says so. Risk travels with
// the tool, so the hub's policy / approvals / audit apply unchanged. Node
// channels become hub Channels (send proxied, inbound → agent). On disconnect
// the connectors turn `unavailable — <nodeName> offline`, their tools are
// unregistered and the WS global `node {name, online}` fires.
//
// Everything that touches daemon modules is injected (NodeRegistryDeps) so the
// registry is testable with a fake socket; nodes/index.ts wires the real ones.
import crypto from "node:crypto";
import { z } from "zod/v4";
import type { Channel, ChannelCapabilities, Connector, ConnectorContext, ConnectorStatus, InboundMessage, OutboundMessage, Tool, ToolContext, ToolResult } from "@jarvis/core";
import {
  NodeToHubMessage,
  NODE_GLOBAL_KIND,
  type HubToNodeMessage,
  type NodeChannelInfo,
  type NodeConnectorInfo,
  type NodeEventInput,
  type NodeHello,
  type NodeInfo,
  type NodeSettingsPayload,
  type NodeToolSpec,
} from "@jarvis/shared";

const HELLO_TIMEOUT_MS = 15_000;
const PING_INTERVAL_MS = 30_000;
/** No frame (pong/status/anything) for this long → the socket is dead. */
const DEAD_AFTER_MS = 90_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const CALL_GRACE_MS = 5_000;
const SEND_TIMEOUT_MS = 30_000;
/** Close codes (4xxx = application). */
export const CLOSE_NO_HELLO = 4400;
export const CLOSE_BAD_HELLO = 4401;
export const CLOSE_REPLACED = 4409;
export const CLOSE_TOKEN_REVOKED = 4403;
export const CLOSE_SHUTDOWN = 1001;

/** What the registry needs from a socket (hono WSContext or a test fake). */
export interface NodeSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface NodeRegistryDeps {
  hubVersion: string;
  /** Is this tool name already taken on the hub (hub-local tools, MCP tools, other nodes)? */
  hasHubTool(name: string): boolean;
  registerConnector(connector: Connector, opts: { trusted: boolean }): Promise<unknown>;
  /** Node went offline: drop the connector's tools, keep the row, re-status (→ unavailable). */
  suspendConnector(id: string): Promise<unknown>;
  unregisterConnector(id: string): Promise<unknown>;
  /** Node statuses changed while online: re-status + broadcast if the state moved. */
  refreshConnector(id: string): Promise<unknown>;
  registerChannel(channel: Channel): Promise<unknown>;
  unregisterChannel(id: string): Promise<unknown>;
  isChannelRunning(id: string): boolean;
  /** Hand an inbound message to the agent (used when the hub channel entry is not running). */
  dispatchInbound(m: InboundMessage): Promise<string>;
  /** Node-side event (connector sources, pairing notices) → hub event bus. */
  emitEvent(event: NodeEventInput, nodeName: string): void;
  /** WS global broadcast (`node`, `connector_status`…). */
  broadcast(kind: string, data: unknown): void;
  /** Hub settings to mirror to the node for its channels (hub channel id → node channel id). */
  settingsFor(channels: { hubId: string; nodeId: string }[]): NodeSettingsPayload;
  log(level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>): void;
  now?: () => number;
  callTimeoutMs?: number;
  /** Timer hooks (tests pass fakes / no-ops). */
  setInterval?: (fn: () => void, ms: number) => () => void;
}

interface Pending<T> {
  resolve: (v: T) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface SessionConnector {
  nodeId: string;
  hubId: string;
  info: NodeConnectorInfo;
  status: ConnectorStatus;
  connector: Connector;
  tools: Tool[];
}

interface SessionChannel {
  nodeId: string;
  hubId: string;
  info: NodeChannelInfo;
  status: ConnectorStatus;
  running: boolean;
  channel: NodeProxyChannel;
}

export interface NodeSession {
  readonly id: string;
  readonly socket: NodeSocketLike;
  readonly tokenId: string;
  readonly tokenName: string;
  readonly openedAt: number;
  /** Set once `hello` was accepted. */
  name: string | null;
  version: string | null;
  platform: string | null;
  lastSeen: number;
  closed: boolean;
  connectors: Map<string, SessionConnector>;
  channels: Map<string, SessionChannel>;
  /** Node tool name → hub tool name. */
  toolNames: Record<string, string>;
  pendingCalls: Map<string, Pending<ToolResult>>;
  pendingSends: Map<string, Pending<{ ok: boolean; error?: string }>>;
  helloTimer: ReturnType<typeof setTimeout> | null;
  stopPing: (() => void) | null;
}

/** What survives a disconnect so `GET /api/nodes` still lists the node. */
interface NodeState {
  name: string;
  session: NodeSession | null;
  tokenId: string;
  tokenName: string;
  version: string | null;
  platform: string | null;
  connectedAt: number | null;
  lastSeen: number | null;
  connectors: { nodeId: string; hubId: string; info: NodeConnectorInfo; status: ConnectorStatus; toolCount: number }[];
  tools: string[];
  channels: { nodeId: string; hubId: string; name: string }[];
}

/** Passthrough schema: the real JSON Schema travels in `jsonSchemaOverride` (same trick as MCP tools). */
const PASSTHROUGH = z.looseObject({});

export class NodeRegistry {
  private readonly deps: NodeRegistryDeps;
  private readonly now: () => number;
  private readonly sessions = new Set<NodeSession>();
  private readonly nodes = new Map<string, NodeState>();

  constructor(deps: NodeRegistryDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
  }

  // ---------------------------------------------------------------------------
  // socket lifecycle (called by the /node/ws route)
  // ---------------------------------------------------------------------------

  /** A token-authenticated socket opened; the node must say hello within HELLO_TIMEOUT_MS. */
  attach(socket: NodeSocketLike, auth: { tokenId: string; tokenName: string }): NodeSession {
    const session: NodeSession = {
      id: crypto.randomUUID(),
      socket,
      tokenId: auth.tokenId,
      tokenName: auth.tokenName,
      openedAt: this.now(),
      name: null,
      version: null,
      platform: null,
      lastSeen: this.now(),
      closed: false,
      connectors: new Map(),
      channels: new Map(),
      toolNames: {},
      pendingCalls: new Map(),
      pendingSends: new Map(),
      helloTimer: null,
      stopPing: null,
    };
    session.helloTimer = setTimeout(() => {
      if (!session.name && !session.closed) {
        this.deps.log("warn", `node socket (token "${auth.tokenName}") sent no hello within ${HELLO_TIMEOUT_MS / 1000} s; closing`);
        this.closeSocket(session, CLOSE_NO_HELLO, "hello timeout");
      }
    }, HELLO_TIMEOUT_MS);
    (session.helloTimer as unknown as { unref?: () => void }).unref?.();
    this.sessions.add(session);
    return session;
  }

  /** One raw frame from a node. Never throws. */
  onMessage(session: NodeSession, raw: string): void {
    if (session.closed) return;
    session.lastSeen = this.now();
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      this.deps.log("warn", `node ${session.name ?? session.tokenName}: non-JSON frame ignored`);
      return;
    }
    const parsed = NodeToHubMessage.safeParse(data);
    if (!parsed.success) {
      const type = (data as { type?: unknown } | null)?.type;
      this.deps.log("warn", `node ${session.name ?? session.tokenName}: invalid "${String(type)}" message ignored`, { issues: parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`) });
      if (type === "hello") this.closeSocket(session, CLOSE_BAD_HELLO, "invalid hello");
      return;
    }
    const m = parsed.data;
    if (m.type === "hello") {
      void this.handleHello(session, m).catch((e) => {
        this.deps.log("error", `registering node "${m.name}" failed`, { error: e });
        this.sendTo(session, { type: "error", message: `registration failed: ${errMsg(e)}` });
        this.closeSocket(session, CLOSE_BAD_HELLO, "registration failed");
      });
      return;
    }
    if (!session.name) {
      this.deps.log("warn", `node socket sent "${m.type}" before hello; ignored`);
      return;
    }
    switch (m.type) {
      case "result": {
        const p = session.pendingCalls.get(m.callId);
        if (!p) return; // cancelled / timed out / unknown
        clearTimeout(p.timer);
        session.pendingCalls.delete(m.callId);
        p.resolve(m.result as ToolResult);
        return;
      }
      case "sent": {
        const p = session.pendingSends.get(m.id);
        if (!p) return;
        clearTimeout(p.timer);
        session.pendingSends.delete(m.id);
        p.resolve({ ok: m.ok, error: m.error });
        return;
      }
      case "inbound": {
        const ch = session.channels.get(m.channel);
        if (!ch) {
          this.deps.log("warn", `node ${session.name}: inbound for unknown channel "${m.channel}" dropped`);
          return;
        }
        const msg: InboundMessage = { ...m.message, channel: ch.hubId };
        if (ch.channel.onInbound) {
          try {
            ch.channel.onInbound(msg);
          } catch (e) {
            this.deps.log("error", `inbound handler for ${ch.hubId} threw`, { error: e });
          }
        } else {
          // The hub channel entry is not running (e.g. not started yet): go straight to the agent and reply ourselves.
          void this.deps
            .dispatchInbound(msg)
            .then((reply) => (reply ? this.sendViaNode(session, ch.nodeId, msg.senderId, { text: reply, replyTo: msg }) : undefined))
            .catch((e) => this.deps.log("error", `reply via ${ch.hubId} failed`, { error: e }));
        }
        return;
      }
      case "status": {
        void this.applyStatus(session, m);
        return;
      }
      case "event": {
        try {
          this.deps.emitEvent(m.event, session.name);
        } catch (e) {
          this.deps.log("warn", `event from node ${session.name} failed`, { error: e });
        }
        return;
      }
      case "pong":
        return;
    }
  }

  /** The socket closed (route onClose) or we closed it. Idempotent. */
  onClose(session: NodeSession): void {
    if (session.closed) return;
    session.closed = true;
    this.sessions.delete(session);
    if (session.helloTimer) clearTimeout(session.helloTimer);
    session.helloTimer = null;
    session.stopPing?.();
    session.stopPing = null;
    for (const [id, p] of session.pendingCalls) {
      clearTimeout(p.timer);
      session.pendingCalls.delete(id);
      p.resolve(unavailableResult(session.name ?? "node", "the node disconnected while the tool was running"));
    }
    for (const [id, p] of session.pendingSends) {
      clearTimeout(p.timer);
      session.pendingSends.delete(id);
      p.resolve({ ok: false, error: `${session.name ?? "node"} disconnected` });
    }
    const name = session.name;
    if (!name) return;
    const state = this.nodes.get(name);
    if (state && state.session === session) {
      state.session = null;
      state.lastSeen = this.now();
      const at = this.now();
      void (async () => {
        for (const c of session.connectors.values()) {
          try {
            await this.deps.suspendConnector(c.hubId);
          } catch (e) {
            this.deps.log("warn", `suspend ${c.hubId} failed`, { error: e });
          }
        }
        for (const ch of session.channels.values()) {
          try {
            await this.deps.unregisterChannel(ch.hubId);
          } catch (e) {
            this.deps.log("warn", `unregister channel ${ch.hubId} failed`, { error: e });
          }
        }
        this.deps.broadcast(NODE_GLOBAL_KIND, { name, online: false, at, tools: 0, connectors: session.connectors.size, channels: 0 });
        this.deps.log("warn", `node "${name}" offline — ${session.connectors.size} connectors unavailable, ${Object.keys(session.toolNames).length} tools unregistered`);
      })();
    }
  }

  /** Close every socket and remove every node connector/channel (hub shutdown). */
  async stopAll(): Promise<void> {
    for (const s of [...this.sessions]) this.closeSocket(s, CLOSE_SHUTDOWN, "hub shutting down");
    for (const state of this.nodes.values()) {
      for (const c of state.connectors) {
        try {
          await this.deps.unregisterConnector(c.hubId);
        } catch {
          /* ignore */
        }
      }
      for (const ch of state.channels) {
        try {
          await this.deps.unregisterChannel(ch.hubId);
        } catch {
          /* ignore */
        }
      }
    }
    this.nodes.clear();
  }

  /** Kick every node connected with this token (after a revoke). */
  disconnectToken(tokenId: string): number {
    let n = 0;
    for (const s of [...this.sessions]) {
      if (s.tokenId !== tokenId) continue;
      this.closeSocket(s, CLOSE_TOKEN_REVOKED, "token revoked");
      n++;
    }
    return n;
  }

  // ---------------------------------------------------------------------------
  // queries
  // ---------------------------------------------------------------------------

  list(): NodeInfo[] {
    return [...this.nodes.values()]
      .map((s) => this.infoOf(s))
      .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }

  get(name: string): NodeInfo | null {
    const s = this.nodes.get(name);
    return s ? this.infoOf(s) : null;
  }

  onlineTokenIds(): Set<string> {
    const out = new Set<string>();
    for (const s of this.sessions) if (s.name) out.add(s.tokenId);
    return out;
  }

  isOnline(name: string): boolean {
    return !!this.nodes.get(name)?.session;
  }

  private infoOf(s: NodeState): NodeInfo {
    const online = !!s.session;
    return {
      name: s.name,
      online,
      ...(s.version ? { version: s.version } : {}),
      ...(s.platform ? { platform: s.platform } : {}),
      tokenId: s.tokenId,
      tokenName: s.tokenName,
      connectedAt: online ? s.connectedAt : null,
      lastSeen: online ? (s.session?.lastSeen ?? s.lastSeen) : s.lastSeen,
      connectors: s.connectors.map((c) => {
        const live = s.session?.connectors.get(c.nodeId);
        const st = online ? this.liveStatus(s.name, live?.status ?? c.status) : offlineStatus(s.name);
        return { id: c.nodeId, hubId: c.hubId, name: c.info.name, category: c.info.category, state: st.state, ...(st.detail ? { detail: st.detail } : {}), toolCount: c.toolCount };
      }),
      tools: online ? [...s.tools] : [],
      channels: s.channels.map((c) => ({ id: c.nodeId, hubId: c.hubId, name: c.name })),
    };
  }

  // ---------------------------------------------------------------------------
  // hello → registration
  // ---------------------------------------------------------------------------

  private async handleHello(session: NodeSession, hello: NodeHello): Promise<void> {
    if (session.name) {
      this.deps.log("warn", `node "${session.name}" sent a second hello; ignored`);
      return;
    }
    if (session.helloTimer) clearTimeout(session.helloTimer);
    session.helloTimer = null;
    const name = hello.name;

    // Newer socket wins: a reconnecting Mac must not be blocked by its own half-dead old socket.
    const prev = this.nodes.get(name);
    if (prev?.session && prev.session !== session) {
      this.deps.log("info", `node "${name}" reconnected; replacing its previous socket`);
      const old = prev.session;
      prev.session = null; // prevent onClose() from suspending the connectors we are about to re-register
      this.closeSocket(old, CLOSE_REPLACED, "replaced by a newer connection");
    }
    // Clean slate: tool sets may have changed since the node was last here.
    if (prev) {
      for (const c of prev.connectors) await this.deps.unregisterConnector(c.hubId).catch(() => undefined);
      for (const ch of prev.channels) await this.deps.unregisterChannel(ch.hubId).catch(() => undefined);
    }

    session.name = name;
    session.version = hello.version;
    session.platform = hello.platform;

    // --- connectors + tools ---------------------------------------------------
    const toolsByConnector = new Map<string, NodeToolSpec[]>();
    for (const t of hello.tools) {
      const arr = toolsByConnector.get(t.connectorId) ?? [];
      arr.push(t);
      toolsByConnector.set(t.connectorId, arr);
    }
    const taken = new Set<string>();
    const resolveName = (spec: NodeToolSpec): string => {
      const plain = spec.name;
      const suffixed = `${plain}__${name}`;
      let chosen = this.deps.hasHubTool(plain) || taken.has(plain) ? suffixed : plain;
      if (taken.has(chosen) || (chosen === suffixed && this.deps.hasHubTool(suffixed))) chosen = `${suffixed}_${crypto.randomBytes(2).toString("hex")}`;
      taken.add(chosen);
      return chosen;
    };
    const toolNames: Record<string, string> = {};
    const toolsFlat: string[] = [];
    let toolCount = 0;
    for (const info of hello.connectors) {
      const hubId = hubConnectorId(name, info.id);
      const specs = toolsByConnector.get(info.id) ?? [];
      const tools: Tool[] = [];
      for (const spec of specs) {
        const hubName = resolveName(spec);
        toolNames[spec.name] = hubName;
        toolsFlat.push(hubName);
        tools.push(this.buildProxyTool(session, spec, hubName, hubName !== spec.name));
      }
      const sc: SessionConnector = { nodeId: info.id, hubId, info, status: info.status, connector: null as unknown as Connector, tools };
      sc.connector = this.buildProxyConnector(session, sc);
      session.connectors.set(info.id, sc);
      toolCount += tools.length;
    }
    session.toolNames = toolNames;

    // Bookkeeping BEFORE the hub registers anything: registerConnector() calls the
    // proxy's status() right away, which looks the node up here — otherwise the very
    // first status would read "offline" and only flip to ready on the next beat.
    const at = this.now();
    const state: NodeState = {
      name,
      session,
      tokenId: session.tokenId,
      tokenName: session.tokenName,
      version: hello.version,
      platform: hello.platform,
      connectedAt: at,
      lastSeen: at,
      connectors: [...session.connectors.values()].map((c) => ({ nodeId: c.nodeId, hubId: c.hubId, info: c.info, status: c.status, toolCount: c.tools.length })),
      tools: toolsFlat.sort(),
      channels: [],
    };
    this.nodes.set(name, state);

    for (const sc of session.connectors.values()) {
      try {
        await this.deps.registerConnector(sc.connector, { trusted: true });
      } catch (e) {
        this.deps.log("error", `could not register ${sc.hubId}`, { error: e });
      }
    }

    // --- channels ---------------------------------------------------------------
    for (const info of hello.channels) {
      const hubId = this.deps.isChannelRunning(info.id) ? `${info.id}__${name}` : info.id;
      const sc: SessionChannel = { nodeId: info.id, hubId, info, status: info.status, running: info.running, channel: null as unknown as NodeProxyChannel };
      sc.channel = new NodeProxyChannel(hubId, `${info.name} (via ${name})`, info.capabilities, {
        status: () => (session.closed ? offlineStatus(name) : this.liveStatus(name, sc.status)),
        send: (target, msg) => this.sendViaNode(session, info.id, target, msg),
      });
      session.channels.set(info.id, sc);
      try {
        await this.deps.registerChannel(sc.channel);
      } catch (e) {
        this.deps.log("error", `could not register channel ${hubId}`, { error: e });
      }
    }

    // --- ack ------------------------------------------------------------------------
    state.channels = [...session.channels.values()].map((c) => ({ nodeId: c.nodeId, hubId: c.hubId, name: c.info.name }));
    this.sendTo(session, {
      type: "hello_ack",
      name,
      hubVersion: this.deps.hubVersion,
      registered: { connectors: session.connectors.size, tools: toolCount, channels: session.channels.size },
      toolNames,
    });
    this.pushSettings(session);
    session.stopPing = (this.deps.setInterval ?? defaultSetInterval)(() => {
      if (session.closed) return;
      if (this.now() - session.lastSeen > DEAD_AFTER_MS) {
        this.deps.log("warn", `node "${name}" silent for ${Math.round((this.now() - session.lastSeen) / 1000)} s; closing socket`);
        this.closeSocket(session, 4000, "no heartbeat");
        return;
      }
      this.sendTo(session, { type: "ping", at: this.now() });
    }, PING_INTERVAL_MS);
    this.deps.broadcast(NODE_GLOBAL_KIND, { name, online: true, at, tools: toolCount, connectors: session.connectors.size, channels: session.channels.size, version: hello.version, platform: hello.platform });
    this.deps.log("info", `node "${name}" online (${hello.platform}, v${hello.version}): ${session.connectors.size} connectors, ${toolCount} tools, ${session.channels.size} channels${Object.entries(toolNames).some(([a, b]) => a !== b) ? `; suffixed: ${Object.entries(toolNames).filter(([a, b]) => a !== b).map(([, b]) => b).join(", ")}` : ""}`);
  }

  private pushSettings(session: NodeSession): void {
    if (!session.channels.size) return;
    try {
      const payload = this.deps.settingsFor([...session.channels.values()].map((c) => ({ hubId: c.hubId, nodeId: c.nodeId })));
      this.sendTo(session, { type: "settings", ...payload });
    } catch (e) {
      this.deps.log("warn", `settings mirror for node ${session.name} failed`, { error: e });
    }
  }

  private async applyStatus(session: NodeSession, m: Extract<NodeToHubMessage, { type: "status" }>): Promise<void> {
    const state = session.name ? this.nodes.get(session.name) : null;
    for (const row of m.connectors) {
      const sc = session.connectors.get(row.id);
      if (!sc) continue;
      const changed = sc.status.state !== row.status.state || sc.status.detail !== row.status.detail;
      sc.status = row.status;
      const persisted = state?.connectors.find((c) => c.nodeId === row.id);
      if (persisted) persisted.status = row.status;
      if (changed) {
        try {
          await this.deps.refreshConnector(sc.hubId);
        } catch (e) {
          this.deps.log("debug", `refresh ${sc.hubId} failed`, { error: e });
        }
      }
    }
    for (const row of m.channels) {
      const ch = session.channels.get(row.id);
      if (!ch) continue;
      ch.status = row.status;
      ch.running = row.running;
    }
    // Pairing/allowlist changes made on the hub reach the node with every status beat.
    this.pushSettings(session);
  }

  // ---------------------------------------------------------------------------
  // proxies
  // ---------------------------------------------------------------------------

  private liveStatus(nodeName: string, st: ConnectorStatus): ConnectorStatus {
    const detail = st.detail ? `via ${nodeName} — ${st.detail}` : `via ${nodeName}`;
    return { state: st.state, detail, ...(st.missing?.length ? { missing: [...st.missing] } : {}) };
  }

  private buildProxyTool(session: NodeSession, spec: NodeToolSpec, hubName: string, suffixed: boolean): Tool & { jsonSchemaOverride: Record<string, unknown>; node: { name: string; toolName: string } } {
    const nodeName = session.name ?? "node";
    const note = suffixed ? `Runs on the Mac node "${nodeName}" — the hub's own \`${spec.name}\` runs on the hub; use this one for the Mac.` : `Runs on the Mac node "${nodeName}".`;
    const registry = this;
    return {
      name: hubName,
      description: `${spec.description.trim()}\n(${note})`.slice(0, 4000),
      inputSchema: PASSTHROUGH as unknown as z.ZodType<Record<string, unknown>>,
      jsonSchemaOverride: normaliseSchema(spec.inputSchema),
      risk: spec.risk,
      ...(spec.hidden ? { hidden: true } : {}),
      node: { name: nodeName, toolName: spec.name },
      run(ctx: ToolContext, input: Record<string, unknown>): Promise<ToolResult> {
        return registry.call(session, spec.name, input, ctx);
      },
    };
  }

  private buildProxyConnector(session: NodeSession, sc: SessionConnector): Connector {
    const nodeName = session.name ?? "node";
    const suffixed = sc.tools.filter((t) => (t as { node?: { toolName: string } }).node?.toolName !== t.name);
    const guidance = [
      sc.info.guidance?.trim() ?? "",
      `These tools run on the Mac node "${nodeName}" (a separate machine from the hub); they are only available while that Mac is online — when it is offline the connector reports "unavailable — ${nodeName} offline" and you should use a hub-side alternative or tell the user.`,
      suffixed.length ? `Tools suffixed \`__${nodeName}\` (${suffixed.map((t) => t.name).join(", ")}) are the Mac variants of hub tools with the same base name: pick the suffixed one when the user means their Mac (local files, apps, shell on the Mac), the plain one for the hub.` : "",
    ]
      .filter(Boolean)
      .join("\n");
    const registry = this;
    return {
      id: sc.hubId,
      name: `${sc.info.name} (${nodeName})`,
      category: sc.info.category,
      description: `${sc.info.description.trim()} Lent by the Mac node "${nodeName}"; configure it on that Mac.`,
      ...(sc.info.icon ? { icon: sc.info.icon } : {}),
      // Requirements are satisfied on the node (its own node.db); the hub never stores them.
      requirements: [],
      status(): ConnectorStatus {
        if (session.closed || !registry.nodes.get(nodeName)?.session) return offlineStatus(nodeName);
        return registry.liveStatus(nodeName, sc.status);
      },
      tools(_ctx: ConnectorContext): Tool[] {
        return sc.tools;
      },
      guidance,
    };
  }

  // ---------------------------------------------------------------------------
  // hub → node requests
  // ---------------------------------------------------------------------------

  /** Proxy one tool call; resolves to an error ToolResult (never throws) when the node is gone or slow. */
  call(session: NodeSession, toolName: string, input: unknown, ctx: Pick<ToolContext, "actor" | "channel" | "signal">): Promise<ToolResult> {
    const nodeName = session.name ?? "node";
    if (session.closed) return Promise.resolve(unavailableResult(nodeName));
    if (ctx.signal?.aborted) return Promise.resolve(errorResult(`${toolName} on ${nodeName}: cancelled before it started.`));
    const callId = crypto.randomUUID();
    const timeoutMs = this.deps.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    return new Promise<ToolResult>((resolve) => {
      const finish = (r: ToolResult) => {
        const p = session.pendingCalls.get(callId);
        if (p) {
          clearTimeout(p.timer);
          session.pendingCalls.delete(callId);
        }
        ctx.signal?.removeEventListener("abort", onAbort);
        resolve(r);
      };
      const onAbort = () => {
        this.sendTo(session, { type: "cancel", callId });
        finish(errorResult(`${toolName} on ${nodeName} was cancelled.`));
      };
      const timer = setTimeout(() => {
        this.sendTo(session, { type: "cancel", callId });
        finish(errorResult(`${toolName} on ${nodeName} timed out after ${Math.round((timeoutMs + CALL_GRACE_MS) / 1000)} s.`));
      }, timeoutMs + CALL_GRACE_MS);
      (timer as unknown as { unref?: () => void }).unref?.();
      session.pendingCalls.set(callId, { resolve: finish, timer });
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      const ok = this.sendTo(session, { type: "call", callId, name: toolName, input: input ?? {}, actor: ctx.actor, ...(ctx.channel ? { channel: ctx.channel } : {}), timeoutMs });
      if (!ok) finish(unavailableResult(nodeName, "the socket write failed"));
    });
  }

  /** Proxy a channel send; throws (like any Channel.send) when the node reports failure. */
  async sendViaNode(session: NodeSession, nodeChannelId: string, target: string | undefined, msg: OutboundMessage): Promise<void> {
    const nodeName = session.name ?? "node";
    if (session.closed) throw new Error(`channel ${nodeChannelId} unavailable — ${nodeName} offline`);
    const id = crypto.randomUUID();
    const outcome = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
      const timer = setTimeout(() => {
        session.pendingSends.delete(id);
        resolve({ ok: false, error: `${nodeName} did not confirm the send within ${SEND_TIMEOUT_MS / 1000} s` });
      }, SEND_TIMEOUT_MS);
      (timer as unknown as { unref?: () => void }).unref?.();
      session.pendingSends.set(id, { resolve, timer });
      const wire = { text: msg.text, ...(msg.images ? { images: msg.images } : {}), ...(msg.urgency ? { urgency: msg.urgency } : {}), ...(msg.replyTo ? { replyTo: stripRaw(msg.replyTo) } : {}) };
      if (!this.sendTo(session, { type: "send", id, channel: nodeChannelId, ...(target ? { target } : {}), msg: wire })) {
        clearTimeout(timer);
        session.pendingSends.delete(id);
        resolve({ ok: false, error: "socket write failed" });
      }
    });
    if (!outcome.ok) throw new Error(outcome.error ?? `send via ${nodeName} failed`);
  }

  // ---------------------------------------------------------------------------
  // plumbing
  // ---------------------------------------------------------------------------

  private sendTo(session: NodeSession, msg: HubToNodeMessage): boolean {
    if (session.closed) return false;
    try {
      session.socket.send(JSON.stringify(msg));
      return true;
    } catch (e) {
      this.deps.log("warn", `send(${msg.type}) to node ${session.name ?? session.tokenName} failed`, { error: e });
      return false;
    }
  }

  private closeSocket(session: NodeSession, code: number, reason: string): void {
    try {
      session.socket.close(code, reason);
    } catch {
      /* ignore */
    }
    // Bun fires onClose asynchronously; settle our state now so callers see a consistent registry.
    this.onClose(session);
  }
}

// ---------------------------------------------------------------------------
// proxy channel
// ---------------------------------------------------------------------------

export class NodeProxyChannel implements Channel {
  readonly requirements = [];
  onInbound: ((m: InboundMessage) => void) | null = null;
  constructor(
    readonly id: string,
    readonly name: string,
    readonly capabilities: ChannelCapabilities,
    private readonly impl: { status: () => ConnectorStatus; send: (target: string | undefined, msg: OutboundMessage) => Promise<void> },
  ) {}
  status(): ConnectorStatus {
    return this.impl.status();
  }
  start(_ctx: ConnectorContext, onInbound: (m: InboundMessage) => void): void {
    this.onInbound = onInbound;
  }
  stop(): void {
    this.onInbound = null;
  }
  send(target: string | undefined, msg: OutboundMessage): Promise<void> {
    return this.impl.send(target, msg);
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** `node_<nodeName>_<connectorId>`, squeezed into the ConnectorRegistry id grammar. */
export function hubConnectorId(nodeName: string, connectorId: string): string {
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9_-]+/g, "_");
  return `node_${clean(nodeName)}_${clean(connectorId)}`.replace(/^[^a-z]+/, "n");
}

export function offlineStatus(nodeName: string): ConnectorStatus {
  return { state: "unavailable", detail: `unavailable — ${nodeName} offline` };
}

export function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true, summary: message.slice(0, 200) };
}

export function unavailableResult(nodeName: string, why?: string): ToolResult {
  return errorResult(`unavailable — ${nodeName} offline${why ? ` (${why})` : ""}. Use a hub-side alternative or tell the user their Mac is not connected.`);
}

function normaliseSchema(s: Record<string, unknown>): Record<string, unknown> {
  const o = { ...(s ?? {}) } as Record<string, unknown>;
  delete o.$schema;
  if (o.type !== "object") return { type: "object", properties: {}, additionalProperties: true };
  if (!o.properties || typeof o.properties !== "object") o.properties = {};
  return o;
}

function stripRaw(m: InboundMessage): InboundMessage {
  const { raw: _raw, ...rest } = m;
  return rest;
}

function defaultSetInterval(fn: () => void, ms: number): () => void {
  const h = setInterval(fn, ms);
  (h as unknown as { unref?: () => void }).unref?.();
  return () => clearInterval(h);
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
