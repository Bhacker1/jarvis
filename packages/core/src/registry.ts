// Tool + connector registries (spec §2, §10).
//
// ToolRegistry: the flat, globally-unique namespace of tools the agent can call.
//   - register(tool) / registerConnector(connector, tools) — duplicates throw
//   - list({visibleOnly}) / get(name) — deterministic (sorted by name)
//   - toProviderSpecs() — JSON Schema specs in sorted order + a stable hash so
//     the provider can cache the prompt prefix per registry version
//   - guidance() — concatenated connector guidance (stable text, cached)
// ConnectorRegistry: catalogue of connectors with a status cache and the
//   tools each connector contributed.
import { createHash } from "node:crypto";
import { z } from "zod/v4";
import { isStrictCompatible } from "./util/schema";
import type {
  Connector,
  ConnectorContext,
  ConnectorStatus,
  ProviderToolSpec,
  Tool,
} from "./types";

/** Anthropic's tool-name constraint. MCP tools `mcp__server__tool` fit too. */
export const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export class DuplicateToolError extends Error {
  constructor(public readonly toolName: string, public readonly existingConnectorId?: string, public readonly newConnectorId?: string) {
    super(
      `Tool "${toolName}" is already registered` +
        (existingConnectorId ? ` by connector "${existingConnectorId}"` : "") +
        (newConnectorId ? ` (attempted by "${newConnectorId}")` : ""),
    );
    this.name = "DuplicateToolError";
  }
}

export class InvalidToolError extends Error {
  constructor(public readonly toolName: string, reason: string) {
    super(`Tool "${toolName}" is invalid: ${reason}`);
    this.name = "InvalidToolError";
  }
}

export class DuplicateConnectorError extends Error {
  constructor(public readonly connectorId: string) {
    super(`Connector "${connectorId}" is already registered`);
    this.name = "DuplicateConnectorError";
  }
}

export interface ListToolsOptions {
  /** Exclude tools flagged `hidden` (pulse-only etc.). Default false. */
  visibleOnly?: boolean;
  /** Restrict to these names (unknown names are ignored). */
  names?: readonly string[];
  /** Restrict to tools owned by these connectors. */
  connectorIds?: readonly string[];
  /** Arbitrary extra filter. */
  filter?: (tool: Tool) => boolean;
}

export interface ProviderSpecsOptions extends ListToolsOptions {}

interface ConnectorMeta {
  id: string;
  name: string;
  guidance?: string;
}

/**
 * Convert a tool's zod/v4 schema to the JSON Schema object the API expects.
 * Unlike util/schema.zodToJsonSchema (which wraps non-objects), this THROWS
 * InvalidToolError for non-object schemas: a tool whose run() expects a
 * string would otherwise silently receive `{value}`.
 */
export function toolJsonSchema(tool: Pick<Tool, "name" | "inputSchema"> & { jsonSchemaOverride?: Record<string, unknown> }): Record<string, unknown> {
  // MCP tools carry the server's original JSON Schema (their zod schema is a passthrough).
  if (tool.jsonSchemaOverride && typeof tool.jsonSchemaOverride === "object") {
    const o = { ...tool.jsonSchemaOverride } as Record<string, unknown>;
    delete o.$schema;
    if (o.type !== "object") throw new InvalidToolError(tool.name, "jsonSchemaOverride must describe an object");
    if (!o.properties) o.properties = {};
    return o;
  }
  let json: Record<string, unknown>;
  try {
    json = z.toJSONSchema(tool.inputSchema as z.ZodType, { unrepresentable: "any", io: "input" }) as Record<string, unknown>;
  } catch (e) {
    throw new InvalidToolError(tool.name, `inputSchema could not be converted to JSON Schema: ${(e as Error).message}`);
  }
  delete json.$schema;
  if (json.type !== "object") {
    throw new InvalidToolError(tool.name, `inputSchema must be a z.object(...) (got type "${String(json.type ?? "unknown")}")`);
  }
  if (!json.properties) json.properties = {};
  closeObjects(json);
  return json;
}

/**
 * zod's input-side JSON Schema leaves `additionalProperties` unset on plain
 * objects (zod strips unknown keys at parse time). For the model that means
 * "send exactly these keys", so we declare it — which is also what makes a
 * schema eligible for strict tool use. Objects that already say something
 * (z.record, z.looseObject, z.catchall) are left alone.
 */
function closeObjects(node: unknown, depth = 0): void {
  if (depth > 32 || !node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const n of node) closeObjects(n, depth + 1);
    return;
  }
  const n = node as Record<string, unknown>;
  if (n.type === "object" && n.properties && typeof n.properties === "object" && n.additionalProperties === undefined) {
    n.additionalProperties = false;
  }
  if (n.properties && typeof n.properties === "object") for (const v of Object.values(n.properties as Record<string, unknown>)) closeObjects(v, depth + 1);
  for (const key of ["items", "anyOf", "oneOf", "allOf", "prefixItems", "additionalProperties"]) {
    if (key in n && typeof n[key] === "object") closeObjects(n[key], depth + 1);
  }
}

/** Stable JSON: keys sorted recursively so the hash does not depend on insertion order. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

/** SHA-256 (hex, 16 chars) over the stable serialisation of the specs. */
export function hashSpecs(specs: readonly ProviderToolSpec[]): string {
  return createHash("sha256").update(stableStringify(specs)).digest("hex").slice(0, 16);
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();
  private readonly schemaCache = new Map<string, Record<string, unknown>>();
  private readonly connectors = new Map<string, ConnectorMeta>();
  /** Bumped on every mutation; used to invalidate the spec cache. */
  private version = 0;
  private specCache: { version: number; key: string; specs: ProviderToolSpec[]; hash: string } | null = null;

  /** Number of registered tools (including hidden). */
  get size(): number {
    return this.tools.size;
  }

  /** Monotonic counter, changes whenever the registry contents change. */
  get revision(): number {
    return this.version;
  }

  /**
   * Register a single tool. Throws DuplicateToolError on a name clash and
   * InvalidToolError on a bad name/schema. Mutates `tool.connectorId` when
   * `connectorId` is supplied (per the Tool contract).
   */
  register(tool: Tool, opts: { connectorId?: string } = {}): this {
    if (!tool || typeof tool !== "object") throw new InvalidToolError(String(tool), "not an object");
    if (typeof tool.name !== "string" || !TOOL_NAME_PATTERN.test(tool.name)) {
      throw new InvalidToolError(String(tool.name), `name must match ${TOOL_NAME_PATTERN} (snake_case, ≤128 chars)`);
    }
    if (typeof tool.description !== "string" || !tool.description.trim()) {
      throw new InvalidToolError(tool.name, "description is required (the model relies on it)");
    }
    if (typeof tool.run !== "function") throw new InvalidToolError(tool.name, "run() is missing");
    if (!tool.inputSchema) throw new InvalidToolError(tool.name, "inputSchema is missing");
    const existing = this.tools.get(tool.name);
    if (existing) throw new DuplicateToolError(tool.name, existing.connectorId, opts.connectorId ?? tool.connectorId);

    const schema = toolJsonSchema(tool); // validates before we mutate state
    if (opts.connectorId) tool.connectorId = opts.connectorId;
    this.tools.set(tool.name, tool);
    this.schemaCache.set(tool.name, schema);
    this.bump();
    return this;
  }

  /**
   * Register all of a connector's tools atomically: if any tool is invalid or
   * clashes, nothing from this call is kept. Records the connector's guidance.
   */
  registerConnector(connector: Pick<Connector, "id" | "name" | "guidance">, tools: readonly Tool[]): this {
    const names = new Set<string>();
    for (const t of tools) {
      if (names.has(t.name)) throw new DuplicateToolError(t.name, connector.id, connector.id);
      names.add(t.name);
      const existing = this.tools.get(t.name);
      if (existing) throw new DuplicateToolError(t.name, existing.connectorId, connector.id);
    }
    // Validate every schema before committing.
    const schemas = tools.map((t) => {
      if (typeof t.name !== "string" || !TOOL_NAME_PATTERN.test(t.name)) {
        throw new InvalidToolError(String(t.name), `name must match ${TOOL_NAME_PATTERN}`);
      }
      if (typeof t.description !== "string" || !t.description.trim()) throw new InvalidToolError(t.name, "description is required");
      if (typeof t.run !== "function") throw new InvalidToolError(t.name, "run() is missing");
      return toolJsonSchema(t);
    });
    tools.forEach((t, i) => {
      t.connectorId = connector.id;
      this.tools.set(t.name, t);
      this.schemaCache.set(t.name, schemas[i]!);
    });
    this.connectors.set(connector.id, { id: connector.id, name: connector.name, guidance: connector.guidance });
    this.bump();
    return this;
  }

  /** Remove one tool. Returns true if it existed. */
  unregister(name: string): boolean {
    const had = this.tools.delete(name);
    this.schemaCache.delete(name);
    if (had) this.bump();
    return had;
  }

  /** Remove every tool owned by a connector (and its guidance). Returns the count removed. */
  unregisterConnector(connectorId: string): number {
    let n = 0;
    for (const [name, t] of this.tools) {
      if (t.connectorId === connectorId) {
        this.tools.delete(name);
        this.schemaCache.delete(name);
        n++;
      }
    }
    const hadMeta = this.connectors.delete(connectorId);
    if (n || hadMeta) this.bump();
    return n;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  /** Tools sorted by name. */
  list(opts: ListToolsOptions = {}): Tool[] {
    const nameFilter = opts.names ? new Set(opts.names) : null;
    const connFilter = opts.connectorIds ? new Set(opts.connectorIds) : null;
    const out: Tool[] = [];
    for (const t of this.tools.values()) {
      if (opts.visibleOnly && t.hidden) continue;
      if (nameFilter && !nameFilter.has(t.name)) continue;
      if (connFilter && !connFilter.has(t.connectorId ?? "")) continue;
      if (opts.filter && !opts.filter(t)) continue;
      out.push(t);
    }
    return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  /** Tool names grouped by connector id ("" for connector-less tools), sorted. */
  byConnector(opts: ListToolsOptions = {}): Map<string, Tool[]> {
    const map = new Map<string, Tool[]>();
    for (const t of this.list(opts)) {
      const key = t.connectorId ?? "";
      const arr = map.get(key) ?? [];
      arr.push(t);
      map.set(key, arr);
    }
    return new Map([...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }

  /** Cached JSON Schema for a registered tool. */
  jsonSchemaFor(name: string): Record<string, unknown> | undefined {
    return this.schemaCache.get(name);
  }

  /**
   * Provider tool specs in deterministic (name-sorted) order. Defaults to
   * visible tools only. Cached per registry revision + option key.
   */
  toProviderSpecs(opts: ProviderSpecsOptions = {}): ProviderToolSpec[] {
    return this.specsWithHash(opts).specs;
  }

  /** Stable hash of `toProviderSpecs(opts)` — changes only when the specs change. */
  hash(opts: ProviderSpecsOptions = {}): string {
    return this.specsWithHash(opts).hash;
  }

  /** Both at once (one computation). */
  specsWithHash(opts: ProviderSpecsOptions = {}): { specs: ProviderToolSpec[]; hash: string } {
    const visibleOnly = opts.visibleOnly ?? true;
    const key = opts.filter
      ? null // custom filters are not cacheable
      : stableStringify({ visibleOnly, names: opts.names ? [...opts.names].sort() : null, connectorIds: opts.connectorIds ? [...opts.connectorIds].sort() : null });
    if (key && this.specCache && this.specCache.version === this.version && this.specCache.key === key) {
      return { specs: this.specCache.specs, hash: this.specCache.hash };
    }
    const specs: ProviderToolSpec[] = this.list({ ...opts, visibleOnly }).map((t) => {
      const inputSchema = this.schemaCache.get(t.name) ?? toolJsonSchema(t);
      const strict = isStrictCompatible(inputSchema);
      const spec: ProviderToolSpec = { name: t.name, description: t.description, inputSchema };
      if (strict) spec.strict = true;
      return spec;
    });
    const hash = hashSpecs(specs);
    if (key) this.specCache = { version: this.version, key, specs, hash };
    return { specs, hash };
  }

  /**
   * Concatenated connector guidance for connectors that currently contribute
   * at least one visible tool, sorted by connector id. Stable text — the
   * persona layer puts it in a cached system block.
   */
  guidance(opts: { visibleOnly?: boolean; connectorIds?: Iterable<string> } = {}): string {
    const visibleOnly = opts.visibleOnly ?? true;
    const only = opts.connectorIds ? new Set(opts.connectorIds) : null;
    const active = new Set<string>();
    for (const t of this.tools.values()) {
      if (visibleOnly && t.hidden) continue;
      if (t.connectorId && (!only || only.has(t.connectorId))) active.add(t.connectorId);
    }
    const sections: string[] = [];
    for (const id of [...active].sort()) {
      const meta = this.connectors.get(id);
      const text = meta?.guidance?.trim();
      if (!text) continue;
      const toolNames = this.list({ visibleOnly, connectorIds: [id] }).map((t) => t.name);
      sections.push(`## ${meta!.name} (${id})\nTools: ${toolNames.join(", ")}\n${text}`);
    }
    return sections.join("\n\n");
  }

  /** A connector's own guidance text (trimmed), or undefined when it has none. */
  connectorGuidance(connectorId: string): string | undefined {
    const text = this.connectors.get(connectorId)?.guidance?.trim();
    return text ? text : undefined;
  }

  /** A connector's display name, or undefined when it never registered. */
  connectorName(connectorId: string): string | undefined {
    return this.connectors.get(connectorId)?.name;
  }

  /** Remove everything (tests / hot reload). */
  clear(): void {
    this.tools.clear();
    this.schemaCache.clear();
    this.connectors.clear();
    this.bump();
  }

  private bump(): void {
    this.version++;
    this.specCache = null;
  }
}

// ---------------------------------------------------------------------------
// ConnectorRegistry
// ---------------------------------------------------------------------------

export interface ConnectorRegistryOptions {
  /** How long a status() result is reused. Default 30 s. */
  statusTtlMs?: number;
  now?: () => number;
  /** Receives (connectorId, error) when a connector's status()/tools() throws. */
  onError?: (connectorId: string, error: unknown) => void;
}

export interface ConnectorEntry {
  connector: Connector;
  /** Tools the connector contributed on activation (empty until activated). */
  tools: Tool[];
  /** Whether tools() has been called and the result registered into a ToolRegistry. */
  activated: boolean;
  /** Whether the user marked this connector trusted (relevant for MCP; default per host). */
  trusted?: boolean;
}

export class ConnectorRegistry {
  private readonly entries = new Map<string, ConnectorEntry>();
  private readonly statusCache = new Map<string, { at: number; status: ConnectorStatus }>();
  private readonly statusTtlMs: number;
  private readonly now: () => number;
  private readonly onError?: (connectorId: string, error: unknown) => void;

  constructor(opts: ConnectorRegistryOptions = {}) {
    this.statusTtlMs = opts.statusTtlMs ?? 30_000;
    this.now = opts.now ?? (() => Date.now());
    this.onError = opts.onError;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Register a connector definition. Throws DuplicateConnectorError. */
  register(connector: Connector, opts: { trusted?: boolean } = {}): this {
    if (!connector || typeof connector.id !== "string" || !/^[a-z][a-z0-9_-]*$/.test(connector.id)) {
      throw new TypeError(`Connector id "${String(connector?.id)}" must be lowercase kebab/snake`);
    }
    if (this.entries.has(connector.id)) throw new DuplicateConnectorError(connector.id);
    this.entries.set(connector.id, { connector, tools: [], activated: false, trusted: opts.trusted });
    return this;
  }

  /** Remove a connector (caller should `deactivate` first to drop its tools). */
  unregister(id: string): boolean {
    this.statusCache.delete(id);
    return this.entries.delete(id);
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  get(id: string): Connector | undefined {
    return this.entries.get(id)?.connector;
  }

  entry(id: string): ConnectorEntry | undefined {
    return this.entries.get(id);
  }

  /** Connectors sorted by category then id. */
  list(opts: { category?: Connector["category"] } = {}): Connector[] {
    return [...this.entries.values()]
      .map((e) => e.connector)
      .filter((c) => !opts.category || c.category === opts.category)
      .sort((a, b) => (a.category === b.category ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.category < b.category ? -1 : 1));
  }

  /** Tools a connector contributed (after activation). */
  toolsFor(id: string): Tool[] {
    return [...(this.entries.get(id)?.tools ?? [])];
  }

  /** Trust flag (undefined when the host never set one). */
  isTrusted(id: string): boolean | undefined {
    return this.entries.get(id)?.trusted;
  }

  setTrusted(id: string, trusted: boolean): void {
    const e = this.entries.get(id);
    if (!e) throw new Error(`Connector "${id}" is not registered`);
    e.trusted = trusted;
  }

  /**
   * Status with caching. Errors thrown by the connector become
   * `{state:"error", detail}` so one bad connector never breaks the catalogue.
   */
  async status(id: string, ctx: ConnectorContext, opts: { force?: boolean } = {}): Promise<ConnectorStatus> {
    const e = this.entries.get(id);
    if (!e) return { state: "unavailable", detail: `Connector "${id}" is not registered.` };
    const cached = this.statusCache.get(id);
    const t = this.now();
    if (!opts.force && cached && t - cached.at < this.statusTtlMs) return cached.status;
    let status: ConnectorStatus;
    try {
      status = normaliseStatus(await e.connector.status(ctx));
    } catch (err) {
      this.onError?.(id, err);
      status = { state: "error", detail: `status() threw: ${errorMessage(err)}` };
    }
    this.statusCache.set(id, { at: t, status });
    return status;
  }

  /** Status of every connector (concurrently), keyed by id. */
  async statusAll(ctx: ConnectorContext, opts: { force?: boolean } = {}): Promise<Record<string, ConnectorStatus>> {
    const ids = this.list().map((c) => c.id);
    const results = await Promise.all(ids.map((id) => this.status(id, ctx, opts)));
    const out: Record<string, ConnectorStatus> = {};
    ids.forEach((id, i) => (out[id] = results[i]!));
    return out;
  }

  /** Drop cached status for one connector (after setup/trust changes) or all. */
  invalidateStatus(id?: string): void {
    if (id) this.statusCache.delete(id);
    else this.statusCache.clear();
  }

  /**
   * Call `connector.tools(ctx)` and register them into `tools`. Idempotent:
   * a second call re-activates (unregister + register) so changed tool sets
   * (e.g. an MCP server's list) are picked up. Throws on duplicate names.
   */
  activate(id: string, ctx: ConnectorContext, tools: ToolRegistry): Tool[] {
    const e = this.entries.get(id);
    if (!e) throw new Error(`Connector "${id}" is not registered`);
    if (e.activated) this.deactivate(id, tools);
    let list: Tool[];
    try {
      list = e.connector.tools(ctx) ?? [];
    } catch (err) {
      this.onError?.(id, err);
      throw err;
    }
    tools.registerConnector(e.connector, list);
    e.tools = [...list];
    e.activated = true;
    return e.tools;
  }

  /** Unregister the connector's tools from `tools`. */
  deactivate(id: string, tools: ToolRegistry): void {
    const e = this.entries.get(id);
    if (!e) return;
    tools.unregisterConnector(id);
    e.tools = [];
    e.activated = false;
  }

  /** Activate every registered connector; connectors that throw are reported via onError and skipped. */
  activateAll(ctx: ConnectorContext, tools: ToolRegistry): { activated: string[]; failed: { id: string; error: string }[] } {
    const activated: string[] = [];
    const failed: { id: string; error: string }[] = [];
    for (const c of this.list()) {
      try {
        this.activate(c.id, ctx, tools);
        activated.push(c.id);
      } catch (err) {
        failed.push({ id: c.id, error: errorMessage(err) });
      }
    }
    return { activated, failed };
  }

  clear(): void {
    this.entries.clear();
    this.statusCache.clear();
  }
}

function normaliseStatus(s: ConnectorStatus | undefined | null): ConnectorStatus {
  if (!s || typeof s !== "object" || typeof s.state !== "string") {
    return { state: "error", detail: "status() returned an invalid value" };
  }
  const out: ConnectorStatus = { state: s.state };
  if (s.detail) out.detail = s.detail;
  if (s.missing?.length) out.missing = [...s.missing];
  if (s.state === "needs_setup" && !out.detail) {
    out.detail = out.missing?.length ? `Missing: ${out.missing.join(", ")}` : "Needs setup.";
  }
  return out;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : JSON.stringify(err);
}
