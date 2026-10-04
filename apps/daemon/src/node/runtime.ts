// Node runtime (docs/CLOUD-SPEC.md "Node protocol", node half). Boots the
// local connectors + channels against the NodeStore, connects OUT to the hub's
// `/node/ws` with `Authorization: Bearer <token>`, announces everything in
// `hello`, then answers `call`/`cancel`/`send`/`settings`/`ping`, forwards
// channel inbound + node events + a periodic `status`, and reconnects with
// exponential backoff (1 s → 60 s). No hub DB, no agent, no policy: the hub
// applies policy/approvals/audit before a `call` ever reaches us.
import type { Actor, Channel, Connector, ConnectorContext, ConnectorStatus, InboundMessage, JarvisEventInput, OutboundMessage, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { isStrictCompatible, toolJsonSchema } from "@jarvis/core";
import { allowlistKey, ownerKey } from "@jarvis/connectors";
import { HubToNodeMessage, type NodeChannelInfo, type NodeConnectorInfo, type NodeHello, type NodeStatusPayload, type NodeToHubMessage, type NodeToolSpec } from "@jarvis/shared";
import { backoffDelay, type BackoffOptions } from "./backoff";
import { makeNodeConnectorContext, makeNodeToolContext, nodeLog, stopAllNodeTimers, type NodeHostDeps, type NodeLogger } from "./context";
import type { NodeStore } from "./store";

const SCOPE = "runtime";
const STATUS_TIMEOUT_MS = 10_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const DEFAULT_STATUS_INTERVAL_MS = 60_000;
/** Inbound messages / events kept while the hub is unreachable. */
const OFFLINE_BUFFER_MAX = 50;
/** Text content handed back over the socket is clipped here (the hub clips again for the model). */
const RESULT_TEXT_CAP = 200_000;

/** The subset of the WebSocket client API the runtime uses (tests pass a fake). */
export interface NodeSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  readonly readyState: number;
}
export type SocketFactory = (url: string, headers: Record<string, string>) => NodeSocket;

const WS_OPEN = 1;

/** Bun's WebSocket client accepts custom headers (needed for `Authorization: Bearer`). */
export const defaultSocketFactory: SocketFactory = (url, headers) => new WebSocket(url, { headers } as unknown as string[]) as unknown as NodeSocket;

/** `wss://hub` → `wss://hub/node/ws`; `https://hub` → `wss://hub/node/ws`; a full `/node/ws` URL is kept. */
export function hubWsUrl(hubUrl: string): string {
  const raw = String(hubUrl ?? "").trim();
  if (!raw) throw new Error("JARVIS_HUB_URL is not set (e.g. wss://hub.tailnet.ts.net)");
  const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `wss://${raw}`);
  if (u.protocol === "https:") u.protocol = "wss:";
  else if (u.protocol === "http:") u.protocol = "ws:";
  if (u.protocol !== "ws:" && u.protocol !== "wss:") throw new Error(`JARVIS_HUB_URL must be ws(s):// or http(s)://, got ${u.protocol}`);
  if (u.pathname === "/" || u.pathname === "") u.pathname = "/node/ws";
  u.search = "";
  u.hash = "";
  return u.toString();
}

export interface NodeRuntimeOptions {
  hubUrl: string;
  token: string;
  name: string;
  version: string;
  platform?: string;
  connectors: Connector[];
  channels: Channel[];
  store: NodeStore;
  backoff?: BackoffOptions;
  statusIntervalMs?: number;
  callTimeoutMs?: number;
  /** Start connector event sources for ready connectors (default true). */
  eventSources?: boolean;
  socketFactory?: SocketFactory;
  log?: NodeLogger;
  now?: () => number;
  dataDir?: string;
}

interface ConnectorEntry {
  connector: Connector;
  ctx: ConnectorContext;
  tools: Tool[];
  status: ConnectorStatus;
  stopSources: (() => void)[];
}

interface ChannelEntry {
  channel: Channel;
  ctx: ConnectorContext;
  status: ConnectorStatus;
  running: boolean;
}

export interface NodeRuntimeStats {
  connections: number;
  hellosAcked: number;
  callsHandled: number;
  lastConnectedAt: number | null;
  lastDisconnectAt: number | null;
  lastError: string | null;
  /** Delay (ms) chosen for the pending reconnect, if any. */
  nextReconnectMs: number | null;
}

export class NodeRuntime {
  readonly name: string;
  private readonly opts: NodeRuntimeOptions;
  private readonly log: NodeLogger;
  private readonly now: () => number;
  private readonly deps: NodeHostDeps;

  private sock: NodeSocket | null = null;
  private stopped = false;
  private started = false;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private statusTimer: ReturnType<typeof setInterval> | null = null;
  private acked = false;
  private hubToolNames: Record<string, string> = {};

  private readonly connectors = new Map<string, ConnectorEntry>();
  private readonly tools = new Map<string, Tool>();
  private readonly channels = new Map<string, ChannelEntry>();
  private readonly inflight = new Map<string, { abort: AbortController; timer: ReturnType<typeof setTimeout> }>();
  private readonly offlineBuffer: NodeToHubMessage[] = [];

  readonly stats: NodeRuntimeStats = { connections: 0, hellosAcked: 0, callsHandled: 0, lastConnectedAt: null, lastDisconnectAt: null, lastError: null, nextReconnectMs: null };

  constructor(opts: NodeRuntimeOptions) {
    this.opts = opts;
    this.name = opts.name;
    this.log = opts.log ?? nodeLog;
    this.now = opts.now ?? (() => Date.now());
    this.deps = {
      store: opts.store,
      emit: (e) => this.forwardEvent(e),
      callTool: (name, input, ctx) => this.callLocalTool(name, input, ctx),
      log: this.log,
      dataDir: opts.dataDir,
    };
  }

  /** True once the hub acknowledged our hello on the current socket. */
  get connected(): boolean {
    return this.acked && this.sock?.readyState === WS_OPEN;
  }

  get socketOpen(): boolean {
    return this.sock?.readyState === WS_OPEN;
  }

  get reconnectAttempt(): number {
    return this.attempt;
  }

  toolNames(): string[] {
    return [...this.tools.keys()].sort();
  }

  channelIds(): string[] {
    return [...this.channels.keys()].sort();
  }

  // ---------------------------------------------------------------------------
  // lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    await this.activateConnectors();
    await this.startChannels();
    this.connect();
    const every = this.opts.statusIntervalMs ?? DEFAULT_STATUS_INTERVAL_MS;
    if (every > 0) {
      this.statusTimer = setInterval(() => void this.sendStatus(), Math.max(1_000, every));
      (this.statusTimer as unknown as { unref?: () => void }).unref?.();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.statusTimer) clearInterval(this.statusTimer);
    this.statusTimer = null;
    for (const { abort, timer } of this.inflight.values()) {
      clearTimeout(timer);
      abort.abort(new Error("node shutting down"));
    }
    this.inflight.clear();
    for (const e of this.connectors.values()) {
      for (const stop of e.stopSources) {
        try {
          stop();
        } catch {
          /* ignore */
        }
      }
      e.stopSources = [];
    }
    for (const e of this.channels.values()) {
      if (!e.running) continue;
      e.running = false;
      try {
        await withTimeout(Promise.resolve(e.channel.stop()), 3_000, `stop(${e.channel.id})`);
      } catch (err) {
        this.log(SCOPE, "warn", `channel ${e.channel.id} stop failed`, { error: err });
      }
    }
    stopAllNodeTimers();
    const s = this.sock;
    this.sock = null;
    this.acked = false;
    try {
      s?.close(1000, "node shutdown");
    } catch {
      /* ignore */
    }
    this.started = false;
  }

  // ---------------------------------------------------------------------------
  // local connectors + channels
  // ---------------------------------------------------------------------------

  private async activateConnectors(): Promise<void> {
    for (const connector of this.opts.connectors) {
      if (this.connectors.has(connector.id)) {
        this.log(SCOPE, "warn", `duplicate connector id "${connector.id}" ignored`);
        continue;
      }
      const ctx = makeNodeConnectorContext(this.deps, connector.id);
      let tools: Tool[] = [];
      try {
        tools = connector.tools(ctx) ?? [];
      } catch (e) {
        this.log(SCOPE, "error", `tools() of "${connector.id}" threw; connector lends no tools`, { error: e });
      }
      const kept: Tool[] = [];
      for (const t of tools) {
        if (this.tools.has(t.name)) {
          this.log(SCOPE, "warn", `tool "${t.name}" from "${connector.id}" clashes with an earlier node tool; skipped`);
          continue;
        }
        t.connectorId = connector.id;
        this.tools.set(t.name, t);
        kept.push(t);
      }
      const status = await this.statusOf(connector, ctx);
      const entry: ConnectorEntry = { connector, ctx, tools: kept, status, stopSources: [] };
      this.connectors.set(connector.id, entry);
      if (status.state === "ready" && this.opts.eventSources !== false) await this.startSources(entry);
    }
    this.log(SCOPE, "info", `${this.connectors.size} local connectors, ${this.tools.size} tools`);
  }

  private async statusOf(connector: Connector, ctx: ConnectorContext): Promise<ConnectorStatus> {
    try {
      const st = await withTimeout(Promise.resolve(connector.status(ctx)), STATUS_TIMEOUT_MS, `status(${connector.id})`);
      return st && typeof st.state === "string" ? st : { state: "error", detail: "status() returned an invalid value" };
    } catch (e) {
      return { state: "error", detail: `status() threw: ${errMsg(e)}` };
    }
  }

  private async startSources(entry: ConnectorEntry): Promise<void> {
    if (!entry.connector.eventSources || entry.stopSources.length) return;
    let list;
    try {
      list = entry.connector.eventSources(entry.ctx) ?? [];
    } catch (e) {
      this.log(SCOPE, "warn", `eventSources() of "${entry.connector.id}" threw`, { error: e });
      return;
    }
    for (const src of list) {
      try {
        const stop = await withTimeout(Promise.resolve(src.start((e) => entry.ctx.emit(e))), 10_000, `start(${entry.connector.id}:${src.id})`);
        if (typeof stop === "function") entry.stopSources.push(stop);
      } catch (e) {
        this.log(SCOPE, "warn", `event source ${entry.connector.id}:${src.id} failed to start`, { error: e });
      }
    }
  }

  private async startChannels(): Promise<void> {
    for (const channel of this.opts.channels) {
      if (this.channels.has(channel.id)) {
        this.log(SCOPE, "warn", `duplicate channel id "${channel.id}" ignored`);
        continue;
      }
      const ctx = makeNodeConnectorContext(this.deps, `channel:${channel.id}`);
      const entry: ChannelEntry = { channel, ctx, status: { state: "unavailable" }, running: false };
      this.channels.set(channel.id, entry);
      await this.startChannel(entry);
    }
    const running = [...this.channels.values()].filter((e) => e.running).map((e) => e.channel.id);
    this.log(SCOPE, "info", `channels running: ${running.join(", ") || "none"}`);
  }

  private async startChannel(entry: ChannelEntry): Promise<ConnectorStatus> {
    try {
      entry.status = await withTimeout(Promise.resolve(entry.channel.status(entry.ctx)), STATUS_TIMEOUT_MS, `status(${entry.channel.id})`);
    } catch (e) {
      entry.status = { state: "error", detail: `status() failed: ${errMsg(e)}` };
    }
    if (entry.running) return entry.status;
    if (entry.status.state !== "ready") {
      // Same trick as the hub's channels module: notify-only channels can still send once configured.
      const attach = (entry.channel as unknown as { attach?: (ctx: ConnectorContext) => void }).attach;
      if (typeof attach === "function") {
        try {
          attach.call(entry.channel, entry.ctx);
        } catch {
          /* optional */
        }
      }
      return entry.status;
    }
    try {
      await entry.channel.start(entry.ctx, (m) => this.forwardInbound(entry.channel.id, m));
      entry.running = true;
      this.log(SCOPE, "info", `channel ${entry.channel.id} started`);
    } catch (e) {
      entry.status = { state: "error", detail: `start failed: ${errMsg(e)}` };
      this.log(SCOPE, "error", `channel ${entry.channel.id} ${entry.status.detail}`);
    }
    return entry.status;
  }

  /** `ctx.callTool` on the node: only read-risk local tools (policy lives on the hub). */
  private async callLocalTool(name: string, input: unknown, ctx: ToolContext): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) return errorResult(`Tool "${name}" is not available on node ${this.name}.`);
    if (tool.risk !== "read") return errorResult(`Tool "${name}" (risk ${tool.risk}) cannot be called tool-to-tool on a node; the hub must call it so policy and approvals apply.`);
    const parsed = tool.inputSchema.safeParse(input ?? {});
    if (!parsed.success) return errorResult(`Invalid input for ${name}: ${formatIssues(parsed.error.issues)}`);
    return sanitizeResult(await tool.run(ctx, parsed.data));
  }

  // ---------------------------------------------------------------------------
  // hello / status payloads
  // ---------------------------------------------------------------------------

  buildHello(): NodeHello {
    const tools: NodeToolSpec[] = [];
    for (const t of this.tools.values()) {
      let inputSchema: Record<string, unknown>;
      try {
        inputSchema = toolJsonSchema(t as Tool & { jsonSchemaOverride?: Record<string, unknown> });
      } catch (e) {
        this.log(SCOPE, "warn", `tool "${t.name}" has an unconvertible schema; not lent`, { error: e });
        continue;
      }
      const spec: NodeToolSpec = { name: t.name, description: t.description, inputSchema, risk: t.risk, connectorId: t.connectorId ?? "unknown" };
      if (isStrictCompatible(inputSchema)) spec.strict = true;
      if (t.hidden) spec.hidden = true;
      tools.push(spec);
    }
    tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const connectors: NodeConnectorInfo[] = [...this.connectors.values()].map((e) => ({
      id: e.connector.id,
      name: e.connector.name,
      category: e.connector.category,
      description: e.connector.description,
      ...(e.connector.icon ? { icon: e.connector.icon } : {}),
      requirements: e.connector.requirements.map((r) => ({ key: r.key, label: r.label, kind: r.kind, ...(r.help ? { help: r.help } : {}), ...(r.optional ? { optional: true } : {}), ...(r.placeholder ? { placeholder: r.placeholder } : {}) })),
      status: plainStatus(e.status),
      ...(e.connector.guidance ? { guidance: e.connector.guidance } : {}),
    }));
    const channels: NodeChannelInfo[] = [...this.channels.values()].map((e) => ({
      id: e.channel.id,
      name: e.channel.name,
      capabilities: e.channel.capabilities,
      requirements: e.channel.requirements.map((r) => ({ key: r.key, label: r.label, kind: r.kind, ...(r.help ? { help: r.help } : {}), ...(r.optional ? { optional: true } : {}), ...(r.placeholder ? { placeholder: r.placeholder } : {}) })),
      status: plainStatus(e.status),
      running: e.running,
    }));
    return { type: "hello", name: this.name, version: this.opts.version, platform: this.opts.platform ?? process.platform, tools, connectors, channels };
  }

  async computeStatus(): Promise<NodeStatusPayload> {
    const connectors: NodeStatusPayload["connectors"] = [];
    for (const e of this.connectors.values()) {
      const prev = e.status.state;
      e.status = await this.statusOf(e.connector, e.ctx);
      if (prev !== "ready" && e.status.state === "ready" && this.opts.eventSources !== false) await this.startSources(e);
      connectors.push({ id: e.connector.id, status: plainStatus(e.status) });
    }
    const channels: NodeStatusPayload["channels"] = [];
    for (const e of this.channels.values()) {
      if (!e.running) await this.startChannel(e);
      else {
        try {
          e.status = await withTimeout(Promise.resolve(e.channel.status(e.ctx)), STATUS_TIMEOUT_MS, `status(${e.channel.id})`);
        } catch (err) {
          e.status = { state: "error", detail: `status() failed: ${errMsg(err)}` };
        }
      }
      channels.push({ id: e.channel.id, status: plainStatus(e.status), running: e.running });
    }
    return { connectors, channels };
  }

  async sendStatus(): Promise<void> {
    if (!this.connected) return;
    try {
      const s = await this.computeStatus();
      this.send({ type: "status", ...s });
    } catch (e) {
      this.log(SCOPE, "warn", "status refresh failed", { error: e });
    }
  }

  // ---------------------------------------------------------------------------
  // socket
  // ---------------------------------------------------------------------------

  private connect(): void {
    if (this.stopped) return;
    let url: string;
    try {
      url = hubWsUrl(this.opts.hubUrl);
    } catch (e) {
      this.stats.lastError = errMsg(e);
      this.log(SCOPE, "error", this.stats.lastError);
      return; // misconfigured: no point retrying
    }
    const factory = this.opts.socketFactory ?? defaultSocketFactory;
    let ws: NodeSocket;
    try {
      ws = factory(url, { Authorization: `Bearer ${this.opts.token}`, "X-Jarvis-Node": this.name });
    } catch (e) {
      this.stats.lastError = errMsg(e);
      this.log(SCOPE, "warn", `connect failed: ${this.stats.lastError}`);
      this.scheduleReconnect();
      return;
    }
    this.sock = ws;
    this.acked = false;
    ws.onopen = () => {
      if (this.sock !== ws) return;
      this.stats.connections++;
      this.stats.lastConnectedAt = this.now();
      this.log(SCOPE, "info", `connected to ${redactUrl(url)}; sending hello (${this.tools.size} tools, ${this.channels.size} channels)`);
      this.rawSend(ws, this.buildHello());
    };
    ws.onmessage = (ev) => {
      if (this.sock !== ws) return;
      this.handle(typeof ev.data === "string" ? ev.data : String(ev.data ?? ""));
    };
    ws.onerror = (ev) => {
      if (this.sock !== ws) return;
      const m = (ev as { message?: string } | undefined)?.message ?? (ev as { error?: { message?: string } } | undefined)?.error?.message ?? "socket error";
      this.stats.lastError = m;
      this.log(SCOPE, "warn", `socket error: ${m}`);
    };
    ws.onclose = (ev) => {
      if (this.sock !== ws) return;
      this.sock = null;
      const wasAcked = this.acked;
      this.acked = false;
      this.stats.lastDisconnectAt = this.now();
      for (const [id, { abort, timer }] of this.inflight) {
        clearTimeout(timer);
        abort.abort(new Error("hub disconnected"));
        this.inflight.delete(id);
      }
      this.log(SCOPE, wasAcked ? "warn" : "info", `disconnected from hub (code ${ev?.code ?? "?"}${ev?.reason ? ` ${ev.reason}` : ""})`);
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = backoffDelay(this.attempt++, this.opts.backoff);
    this.stats.nextReconnectMs = delay;
    this.log(SCOPE, "info", `reconnecting in ${delay >= 1000 ? `${Math.round(delay / 100) / 10} s` : `${delay} ms`} (attempt ${this.attempt})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.stats.nextReconnectMs = null;
      this.connect();
    }, delay);
    (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
  }

  private rawSend(ws: NodeSocket, msg: NodeToHubMessage): boolean {
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch (e) {
      this.log(SCOPE, "warn", `send(${msg.type}) failed`, { error: e });
      return false;
    }
  }

  /** Send when the hub acknowledged us; `pong`/`result` go out on any open socket. */
  private send(msg: NodeToHubMessage): boolean {
    const ws = this.sock;
    if (!ws || ws.readyState !== WS_OPEN) return false;
    if (!this.acked && msg.type !== "hello" && msg.type !== "pong" && msg.type !== "result") return false;
    return this.rawSend(ws, msg);
  }

  private buffer(msg: NodeToHubMessage): void {
    if (this.offlineBuffer.length >= OFFLINE_BUFFER_MAX) this.offlineBuffer.shift();
    this.offlineBuffer.push(msg);
  }

  private flushBuffer(): void {
    while (this.offlineBuffer.length && this.connected) {
      const m = this.offlineBuffer.shift()!;
      if (!this.send(m)) {
        this.offlineBuffer.unshift(m);
        break;
      }
    }
  }

  private forwardInbound(channel: string, m: InboundMessage): void {
    const message = {
      channel: m.channel || channel,
      senderId: String(m.senderId ?? ""),
      text: String(m.text ?? ""),
      ...(m.senderName ? { senderName: m.senderName } : {}),
      ...(m.attachments?.length ? { attachments: m.attachments } : {}),
      ...(m.threadKey ? { threadKey: m.threadKey } : {}),
      ...(m.canApprove !== undefined ? { canApprove: m.canApprove } : {}),
    };
    const msg: NodeToHubMessage = { type: "inbound", channel, message };
    if (!this.send(msg)) {
      this.log(SCOPE, "info", `hub offline; buffering inbound from ${channel}`);
      this.buffer(msg);
    }
  }

  private forwardEvent(e: JarvisEventInput): void {
    if (!e || typeof e.type !== "string" || !e.type.trim()) return;
    const msg: NodeToHubMessage = {
      type: "event",
      event: { type: e.type, title: String(e.title ?? e.type).slice(0, 300), source: e.source || this.name, ...(e.data ? { data: e.data } : {}), ...(e.urgency ? { urgency: e.urgency } : {}), ...(e.fingerprint ? { fingerprint: e.fingerprint } : {}) },
    };
    if (!this.send(msg)) this.buffer(msg);
  }

  // ---------------------------------------------------------------------------
  // hub → node
  // ---------------------------------------------------------------------------

  /** Handle one raw frame from the hub (exported for tests). */
  handle(raw: string): void {
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      this.log(SCOPE, "warn", "hub sent a non-JSON frame; ignored");
      return;
    }
    const parsed = HubToNodeMessage.safeParse(data);
    if (!parsed.success) {
      this.log(SCOPE, "warn", "hub sent an unknown message; ignored", { type: (data as { type?: unknown } | null)?.type });
      return;
    }
    const m = parsed.data;
    switch (m.type) {
      case "hello_ack":
        this.acked = true;
        this.attempt = 0;
        this.stats.hellosAcked++;
        this.hubToolNames = m.toolNames;
        this.log(SCOPE, "info", `hub ${m.hubVersion} registered ${m.registered.connectors} connectors, ${m.registered.tools} tools, ${m.registered.channels} channels for node "${m.name}"`);
        this.flushBuffer();
        break;
      case "call":
        void this.runCall(m);
        break;
      case "cancel": {
        const c = this.inflight.get(m.callId);
        if (c) c.abort.abort(new Error("cancelled by hub"));
        break;
      }
      case "send":
        void this.runSend(m);
        break;
      case "settings":
        this.applySettings(m);
        break;
      case "ping":
        this.send({ type: "pong", at: m.at });
        break;
      case "error":
        this.stats.lastError = m.message;
        this.log(SCOPE, "warn", `hub error: ${m.message}`);
        break;
    }
  }

  /** Hub-side name of one of our tools (after the hub resolved clashes), once acked. */
  hubToolName(local: string): string {
    return this.hubToolNames[local] ?? local;
  }

  private async runCall(m: Extract<HubToNodeMessage, { type: "call" }>): Promise<void> {
    const reply = (result: ToolResult) => this.send({ type: "result", callId: m.callId, result: sanitizeResult(result) });
    const tool = this.tools.get(m.name);
    if (!tool) {
      reply(errorResult(`Tool "${m.name}" is not available on node ${this.name}.`));
      return;
    }
    const parsed = tool.inputSchema.safeParse(m.input ?? {});
    if (!parsed.success) {
      reply(errorResult(`Invalid input for ${m.name}: ${formatIssues(parsed.error.issues)}`));
      return;
    }
    const abort = new AbortController();
    const timeoutMs = Math.max(1_000, m.timeoutMs ?? this.opts.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS);
    const timer = setTimeout(() => abort.abort(new Error(`timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    this.inflight.set(m.callId, { abort, timer });
    const ctx = makeNodeToolContext(this.deps, m.actor as Actor, m.channel, abort.signal);
    const t0 = this.now();
    let result: ToolResult;
    try {
      result = await raceAbort(tool.run(ctx, parsed.data), abort.signal);
    } catch (e) {
      result = errorResult(`${m.name} failed on ${this.name}: ${errMsg(e)}`);
    } finally {
      clearTimeout(timer);
      this.inflight.delete(m.callId);
    }
    this.stats.callsHandled++;
    this.log(SCOPE, "info", `${m.name} → ${result.isError ? "error" : "ok"} in ${this.now() - t0} ms`, { actor: m.actor.kind });
    reply(result);
  }

  private async runSend(m: Extract<HubToNodeMessage, { type: "send" }>): Promise<void> {
    const entry = this.channels.get(m.channel);
    const done = (ok: boolean, error?: string) => this.send({ type: "sent", id: m.id, ok, ...(error ? { error } : {}) });
    if (!entry) {
      done(false, `channel "${m.channel}" is not on node ${this.name}`);
      return;
    }
    if (!entry.running) await this.startChannel(entry);
    try {
      const msg: OutboundMessage = { text: m.msg.text, ...(m.msg.images ? { images: m.msg.images } : {}), ...(m.msg.urgency ? { urgency: m.msg.urgency } : {}), ...(m.msg.replyTo ? { replyTo: m.msg.replyTo as InboundMessage } : {}) };
      await entry.channel.send(m.target, msg);
      done(true);
    } catch (e) {
      done(false, errMsg(e));
    }
  }

  private applySettings(m: Extract<HubToNodeMessage, { type: "settings" }>): void {
    let n = 0;
    try {
      for (const [channel, list] of Object.entries(m.allowlists ?? {})) {
        if (!this.channels.has(channel)) continue;
        this.opts.store.setSetting(allowlistKey(channel), list.filter((s) => typeof s === "string" && s.length > 0));
        n++;
      }
      for (const [channel, owner] of Object.entries(m.owners ?? {})) {
        if (!this.channels.has(channel)) continue;
        this.opts.store.setSetting(ownerKey(channel), owner || null);
        n++;
      }
      for (const [key, value] of Object.entries(m.settings ?? {})) {
        if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(key)) continue;
        this.opts.store.setSetting(key, value);
        n++;
      }
    } catch (e) {
      this.log(SCOPE, "warn", "applying hub settings failed", { error: e });
    }
    if (n) this.log(SCOPE, "debug", `mirrored ${n} setting(s) from the hub`);
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

export function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true, summary: message.slice(0, 200) };
}

/** Make a ToolResult safe to JSON-encode and validate on the hub. */
export function sanitizeResult(r: ToolResult | null | undefined): ToolResult {
  if (!r || typeof r !== "object" || !Array.isArray(r.content)) return errorResult("tool returned an invalid result");
  const content: ToolResult["content"] = [];
  for (const c of r.content) {
    if (!c || typeof c !== "object") continue;
    if (c.type === "text") content.push({ type: "text", text: clip(String(c.text ?? ""), RESULT_TEXT_CAP) });
    else if (c.type === "image" && typeof c.dataBase64 === "string") content.push({ type: "image", mediaType: c.mediaType, dataBase64: c.dataBase64 });
    else if (c.type === "json") {
      try {
        content.push({ type: "json", value: JSON.parse(JSON.stringify(c.value ?? null)) });
      } catch {
        content.push({ type: "text", text: "[unserialisable json block]" });
      }
    }
  }
  const out: ToolResult = { content };
  if (r.isError) out.isError = true;
  if (typeof r.summary === "string") out.summary = r.summary.slice(0, 500);
  return out;
}

function plainStatus(s: ConnectorStatus): ConnectorStatus {
  const out: ConnectorStatus = { state: s.state };
  if (s.detail) out.detail = String(s.detail).slice(0, 500);
  if (s.missing?.length) out.missing = [...s.missing];
  return out;
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}\n…(${s.length - max} more chars clipped on the node)` : s;
}

function formatIssues(issues: { path: PropertyKey[]; message: string }[]): string {
  return issues
    .slice(0, 8)
    .map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`)
    .join("; ");
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return "hub";
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)} s`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}
