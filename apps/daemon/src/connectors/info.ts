// ConnectorInfo assembly for `/api/connectors` (MK2-API). Pure given its inputs
// so it is unit-testable: requirement `configured` flags never carry values,
// tool rows carry the effective policy, event sources carry `running`.
import { resolveDecision, isPolicyDecision, type Connector, type ConnectorStatus, type PolicyDecision, type Tool, type ToolRegistry, type ConnectorCategory } from "@jarvis/core";
import type { ConnectorCategorySummary, ConnectorInfoFull, ConnectorRequirement, ToolInfo } from "@jarvis/shared";

export interface InfoDeps {
  getSecret(key: string): string | null;
  getSetting<T = unknown>(key: string, fallback: T): T;
  /** Per-tool policy override (`policy.<toolName>`), or undefined. */
  getPolicyOverride(toolName: string): PolicyDecision | undefined;
  getShellAllowlist(): readonly string[];
  /** Host-provided check for `oauth` requirements (e.g. Google's refresh token). Falls back to secret/setting presence. */
  isOauthConfigured?(connectorId: string, key: string): boolean | undefined;
}

export interface EventSourceRow {
  id: string;
  description: string;
  running: boolean;
}

export const CATEGORY_LABELS: Record<ConnectorCategory, string> = {
  system: "System",
  apple: "Apple apps",
  web: "Web",
  data: "Data & finance",
  dev: "Developer",
  google: "Google",
  comms: "Communications",
  productivity: "Productivity",
  home: "Smart home",
  media: "Media",
  health: "Health",
  business: "Business",
  meta: "JARVIS",
};

export const CATEGORY_ORDER: ConnectorCategory[] = ["meta", "google", "comms", "productivity", "dev", "system", "apple", "web", "data", "business", "health", "home", "media"];

/** Mark I host connectors + anything under apps/daemon (memory, pulse, protocols). */
export const HOST_CONNECTOR_IDS = new Set(["tasks", "crm", "claude_code", "google", "apple_health", "school", "connectors_meta", "mcp_meta", "memory", "pulse", "protocols", "channels", "scheduler", "briefing"]);

function hasValue(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === "string") return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

/** Whether a requirement has a value, WITHOUT returning the value. */
export function requirementConfigured(deps: InfoDeps, connectorId: string, req: ConnectorRequirement, status: ConnectorStatus | null): boolean {
  switch (req.kind) {
    case "secret":
      return deps.getSecret(req.key) !== null;
    case "setting":
      return hasValue(deps.getSetting<unknown>(req.key, null));
    case "oauth": {
      const host = deps.isOauthConfigured?.(connectorId, req.key);
      if (host !== undefined) return host;
      return deps.getSecret(req.key) !== null || hasValue(deps.getSetting<unknown>(req.key, null));
    }
    case "permission":
    case "binary":
    default: {
      // Only the connector can really tell; trust its `missing` list, else its state.
      if (!status) return false;
      if (status.missing?.length) return !status.missing.includes(req.key);
      return status.state === "ready";
    }
  }
}

export function requirementRows(deps: InfoDeps, connectorId: string, reqs: readonly ConnectorRequirement[], status: ConnectorStatus | null): ConnectorRequirement[] {
  return reqs.map((r) => ({
    key: r.key,
    label: r.label,
    kind: r.kind,
    ...(r.help ? { help: r.help } : {}),
    ...(r.optional ? { optional: true } : {}),
    ...(r.placeholder ? { placeholder: r.placeholder } : {}),
    configured: requirementConfigured(deps, connectorId, r, status),
  }));
}

export function toolInfoRow(deps: InfoDeps, registry: ToolRegistry | null, t: Tool, connectorTrusted: boolean): ToolInfo {
  const override = deps.getPolicyOverride(t.name);
  const policy = resolveDecision({
    tool: t,
    overrides: isPolicyDecision(override) ? { [t.name]: override } : null,
    connectorTrusted,
    shellAllowlist: deps.getShellAllowlist(),
  });
  return {
    name: t.name,
    description: t.description,
    inputSchema: registry?.jsonSchemaFor(t.name) ?? { type: "object", properties: {} },
    risk: t.risk,
    connectorId: t.connectorId,
    hidden: !!t.hidden,
    policy,
    policyOverridden: isPolicyDecision(override),
  };
}

export interface BuildInfoInput {
  connector: Connector;
  status: ConnectorStatus;
  tools: Tool[];
  trusted: boolean;
  eventSources: EventSourceRow[];
  registry: ToolRegistry | null;
  host?: boolean;
}

export function buildConnectorInfo(deps: InfoDeps, input: BuildInfoInput): ConnectorInfoFull {
  const { connector: c, status } = input;
  const st: ConnectorStatus = { state: status.state, ...(status.detail ? { detail: status.detail } : {}), ...(status.missing?.length ? { missing: [...status.missing] } : {}) };
  const tools = input.tools.map((t) => toolInfoRow(deps, input.registry, t, input.trusted));
  const oauth = c.requirements.some((r) => r.kind === "oauth");
  return {
    id: c.id,
    name: c.name,
    category: c.category,
    description: c.description,
    ...(c.icon ? { icon: c.icon } : {}),
    requirements: requirementRows(deps, c.id, c.requirements, st),
    status: st,
    state: st.state,
    ...(st.detail ? { detail: st.detail } : {}),
    ...(st.missing ? { missing: st.missing } : {}),
    trusted: input.trusted,
    toolCount: tools.length,
    tools,
    eventSources: input.eventSources,
    host: input.host ?? (HOST_CONNECTOR_IDS.has(c.id) || c.id.startsWith("mcp_")),
    ...(oauth ? { oauth: true } : {}),
  };
}

export function categorySummaries(infos: readonly { category: ConnectorCategory; state: string }[]): ConnectorCategorySummary[] {
  const map = new Map<ConnectorCategory, { count: number; ready: number }>();
  for (const i of infos) {
    const row = map.get(i.category) ?? { count: 0, ready: 0 };
    row.count++;
    if (i.state === "ready") row.ready++;
    map.set(i.category, row);
  }
  const order = (c: ConnectorCategory) => {
    const idx = CATEGORY_ORDER.indexOf(c);
    return idx === -1 ? 99 : idx;
  };
  return [...map.entries()]
    .sort(([a], [b]) => order(a) - order(b))
    .map(([id, r]) => ({ id, label: CATEGORY_LABELS[id] ?? id, count: r.count, ready: r.ready }));
}

/** Strip anything that could leak a credential from an arbitrary error/detail string. */
export function scrubDetail(s: string | undefined): string | undefined {
  if (!s) return s;
  return s.replace(/(sk-[A-Za-z0-9_-]{8,}|xox[abp]-[A-Za-z0-9-]{10,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|[0-9]{8,}:[A-Za-z0-9_-]{30,})/g, "[redacted]");
}
