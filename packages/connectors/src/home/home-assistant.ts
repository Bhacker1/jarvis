// home_assistant connector — Home Assistant REST API.
// Setting `home_assistant.url` (e.g. http://homeassistant.local:8123), secret
// `home_assistant.token` (a long-lived access token from the HA profile page).
import { z } from "zod/v4";
import type { Connector, ConnectorContext, Tool, ToolContext } from "@jarvis/core";
import { bearer, capList, clampInt, defineTool, errorResult, jsonResult, settingString, textResult, timedTest, webFetch } from "../_util/dev-common";

export interface HaEntity {
  entity_id: string;
  state: string;
  attributes?: Record<string, unknown>;
  last_changed?: string;
  last_updated?: string;
}

export interface HaEntitySummary {
  entityId: string;
  domain: string;
  name: string;
  state: string;
  unit?: string;
  lastChanged?: string;
  /** A few useful attributes (brightness, temperature, …) — not the whole blob. */
  attrs?: Record<string, unknown>;
}

const INTERESTING_ATTRS = ["brightness", "color_temp", "rgb_color", "temperature", "current_temperature", "target_temp_high", "target_temp_low", "hvac_action", "humidity", "battery_level", "media_title", "media_artist", "volume_level", "percentage", "position", "device_class", "unit_of_measurement"];

/** Domain of an entity id (`light.kitchen` → `light`). */
export function entityDomain(entityId: string): string {
  const i = entityId.indexOf(".");
  return i > 0 ? entityId.slice(0, i) : "";
}

/** Reduce a raw HA state to a compact summary (pure). */
export function summariseEntity(e: HaEntity): HaEntitySummary {
  const attrs = e.attributes ?? {};
  const out: HaEntitySummary = {
    entityId: e.entity_id,
    domain: entityDomain(e.entity_id),
    name: typeof attrs.friendly_name === "string" ? attrs.friendly_name : e.entity_id,
    state: e.state,
  };
  if (typeof attrs.unit_of_measurement === "string") out.unit = attrs.unit_of_measurement;
  if (e.last_changed) out.lastChanged = e.last_changed;
  const picked: Record<string, unknown> = {};
  for (const k of INTERESTING_ATTRS) if (k in attrs && k !== "unit_of_measurement") picked[k] = attrs[k];
  if (Object.keys(picked).length) out.attrs = picked;
  return out;
}

/**
 * Filter entities by domain(s), free-text (matches id or friendly name, case-insensitive)
 * and optionally hide unavailable/unknown ones (pure; unit-tested).
 */
export function filterEntities(entities: readonly HaEntity[], opts: { domain?: string | string[]; search?: string; hideUnavailable?: boolean } = {}): HaEntity[] {
  const domains = (Array.isArray(opts.domain) ? opts.domain : opts.domain ? [opts.domain] : []).map((d) => d.trim().toLowerCase()).filter(Boolean);
  const q = opts.search?.trim().toLowerCase() ?? "";
  return entities.filter((e) => {
    if (!e || typeof e.entity_id !== "string") return false;
    if (domains.length && !domains.includes(entityDomain(e.entity_id).toLowerCase())) return false;
    if (opts.hideUnavailable && (e.state === "unavailable" || e.state === "unknown")) return false;
    if (q) {
      const name = typeof e.attributes?.friendly_name === "string" ? e.attributes.friendly_name.toLowerCase() : "";
      if (!e.entity_id.toLowerCase().includes(q) && !name.includes(q)) return false;
    }
    return true;
  });
}

/** Validate `domain.object_id`. */
export function isEntityId(s: string): boolean {
  return /^[a-z_]+\.[a-z0-9_]+$/.test(s);
}

function config(ctx: Pick<ToolContext, "getSecret" | "getSetting">): { url: string; token: string } {
  const url = settingString(ctx as never, "home_assistant.url");
  const token = ctx.getSecret("home_assistant.token");
  if (!url) throw new Error("Home Assistant URL missing — set setting `home_assistant.url` (e.g. http://homeassistant.local:8123).");
  if (!token) throw new Error("Home Assistant token missing — create a long-lived access token (Profile → Security) and save it as secret `home_assistant.token`.");
  return { url: url.replace(/\/+$/, ""), token };
}

async function ha<T = unknown>(ctx: Pick<ToolContext, "getSecret" | "getSetting" | "signal">, path: string, opts: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
  const { url, token } = config(ctx);
  const res = await webFetch(`${url}/api${path}`, {
    method: opts.method ?? "GET",
    headers: bearer(token, { accept: "application/json", ...(opts.body !== undefined ? { "content-type": "application/json" } : {}) }),
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    timeoutMs: opts.timeoutMs ?? 15_000,
    signal: ctx.signal,
    maxBytes: 8 * 1024 * 1024,
  });
  if (res.status === 401 || res.status === 403) throw new Error(`Home Assistant rejected the token (HTTP ${res.status}). Re-create the long-lived token and update secret \`home_assistant.token\`.`);
  if (res.status === 404) throw new Error(`Home Assistant: ${path} not found (HTTP 404).`);
  if (!res.ok) throw new Error(`Home Assistant HTTP ${res.status}: ${res.text.slice(0, 300)}`);
  try {
    return (res.text ? JSON.parse(res.text) : null) as T;
  } catch {
    throw new Error(`Home Assistant returned a non-JSON body for ${path}`);
  }
}

function listEntitiesTool(): Tool {
  return defineTool({
    name: "home_assistant_list_entities",
    description:
      "List Home Assistant entities with their current state, filtered by domain (light, switch, sensor, climate, media_player, cover, lock, …) and/or a name search. Returns entity ids you can pass to home_assistant_get_state / home_assistant_call_service. Read-only.",
    inputSchema: z.object({
      domain: z.union([z.string(), z.array(z.string())]).optional().describe("Domain or list of domains to include, e.g. 'light' or ['light','switch']."),
      search: z.string().optional().describe("Case-insensitive match on entity id or friendly name."),
      includeUnavailable: z.boolean().optional().describe("Include entities whose state is unavailable/unknown (default false)."),
      limit: z.number().int().min(1).max(500).optional().describe("Max entities (default 100)."),
    }),
    risk: "read",
    async run(ctx, input) {
      const all = await ha<HaEntity[]>(ctx, "/states");
      const filtered = filterEntities(Array.isArray(all) ? all : [], { domain: input.domain, search: input.search, hideUnavailable: !input.includeUnavailable });
      filtered.sort((a, b) => a.entity_id.localeCompare(b.entity_id));
      const { items, truncated } = capList(filtered.map(summariseEntity), clampInt(input.limit, 100, 1, 500));
      const domains = Array.from(new Set(filtered.map((e) => entityDomain(e.entity_id)))).sort();
      return jsonResult({ total: filtered.length, truncated, domains, entities: items }, `${filtered.length} entit${filtered.length === 1 ? "y" : "ies"}`);
    },
  });
}

function getStateTool(): Tool {
  return defineTool({
    name: "home_assistant_get_state",
    description: "Get the full state and attributes of one Home Assistant entity (e.g. 'light.kitchen', 'sensor.living_room_temperature'). Read-only.",
    inputSchema: z.object({ entityId: z.string().min(3).describe("Entity id in domain.object_id form.") }),
    risk: "read",
    async run(ctx, input) {
      const id = input.entityId.trim().toLowerCase();
      if (!isEntityId(id)) return errorResult(`Invalid entity id "${input.entityId}" — expected domain.object_id, e.g. light.kitchen.`);
      const e = await ha<HaEntity>(ctx, `/states/${encodeURIComponent(id)}`);
      return jsonResult({ ...summariseEntity(e), attributes: e.attributes ?? {}, lastUpdated: e.last_updated }, `${id}: ${e.state}`);
    },
  });
}

function callServiceTool(): Tool {
  return defineTool({
    name: "home_assistant_call_service",
    description:
      "Call a Home Assistant service to control devices, e.g. domain 'light' service 'turn_on' with data {entity_id:'light.kitchen', brightness_pct:40}; 'switch'/'toggle'; 'climate'/'set_temperature' {entity_id, temperature}; 'media_player'/'media_pause'; 'script'/'turn_on'; 'scene'/'turn_on'. Returns the entities whose state changed. Local, reversible action.",
    inputSchema: z.object({
      domain: z.string().min(1).describe("Service domain, e.g. 'light', 'switch', 'climate', 'scene', 'script', 'automation', 'media_player', 'cover', 'lock', 'notify'."),
      service: z.string().min(1).describe("Service name, e.g. 'turn_on', 'turn_off', 'toggle', 'set_temperature'."),
      data: z.record(z.string(), z.unknown()).optional().describe("Service data; usually includes entity_id (string or array) plus service-specific fields."),
    }),
    risk: "write",
    async run(ctx, input) {
      const domain = input.domain.trim().toLowerCase();
      const service = input.service.trim().toLowerCase();
      if (!/^[a-z_]+$/.test(domain) || !/^[a-z0-9_]+$/.test(service)) return errorResult("domain and service must be snake_case identifiers.");
      const data = input.data ?? {};
      const eid = data.entity_id;
      const ids = Array.isArray(eid) ? eid : typeof eid === "string" ? [eid] : [];
      for (const id of ids) if (typeof id !== "string" || !isEntityId(id)) return errorResult(`Invalid entity_id in data: ${String(id)}`);
      const changed = await ha<HaEntity[]>(ctx, `/services/${domain}/${service}`, { method: "POST", body: data, timeoutMs: 20_000 });
      const list = Array.isArray(changed) ? changed.map(summariseEntity) : [];
      ctx.log("info", "home_assistant_call_service", { domain, service, entities: ids });
      const text = list.length ? list.map((e) => `${e.name} (${e.entityId}) → ${e.state}`).join("\n") : `${domain}.${service} called${ids.length ? ` on ${ids.join(", ")}` : ""}; no state change reported yet.`;
      return textResult(text, `${domain}.${service}${ids.length ? ` ${ids.join(",")}` : ""}`);
    },
  });
}

function listServicesTool(): Tool {
  return defineTool({
    name: "home_assistant_list_services",
    description: "List the services a Home Assistant domain exposes (name, description, fields) so you can call them correctly with home_assistant_call_service. Read-only.",
    inputSchema: z.object({ domain: z.string().min(1).describe("Domain to inspect, e.g. 'light' or 'climate'.") }),
    risk: "read",
    async run(ctx, input) {
      const domain = input.domain.trim().toLowerCase();
      const all = await ha<{ domain: string; services: Record<string, { name?: string; description?: string; fields?: Record<string, unknown> }> }[]>(ctx, "/services");
      const d = (Array.isArray(all) ? all : []).find((x) => x.domain === domain);
      if (!d) return errorResult(`Domain "${domain}" has no services (known domains: ${(Array.isArray(all) ? all : []).map((x) => x.domain).sort().join(", ")}).`);
      const services = Object.entries(d.services ?? {}).map(([name, s]) => ({ name, description: s.description ?? s.name ?? "", fields: Object.keys(s.fields ?? {}) }));
      return jsonResult({ domain, services }, `${services.length} service(s) in ${domain}`);
    },
  });
}

export const homeAssistantConnector: Connector = {
  id: "home_assistant",
  name: "Home Assistant",
  category: "home",
  description: "Read entity states and call services on a Home Assistant instance over its REST API (lights, switches, climate, media, scenes, scripts).",
  icon: "house",
  requirements: [
    { key: "home_assistant.url", label: "Home Assistant URL", kind: "setting", placeholder: "http://homeassistant.local:8123", help: "Base URL of the instance (reachable from this Mac / over Tailscale)." },
    { key: "home_assistant.token", label: "Long-lived access token", kind: "secret", help: "Home Assistant → your profile → Security → Long-lived access tokens → Create token." },
  ],
  guidance: "Use home_assistant_list_entities with a domain filter to find entity ids before controlling anything. Prefer scene/script services when the user names a scene. Report the resulting state, not the request.",
  status(ctx: ConnectorContext) {
    const missing: string[] = [];
    if (!settingString(ctx, "home_assistant.url")) missing.push("home_assistant.url");
    if (!ctx.getSecret("home_assistant.token")) missing.push("home_assistant.token");
    if (missing.length) return { state: "needs_setup", detail: `Missing ${missing.join(" and ")}. Set the instance URL and paste a long-lived access token.`, missing };
    return { state: "ready", detail: `configured for ${settingString(ctx, "home_assistant.url")}` };
  },
  tools() {
    return [listEntitiesTool(), getStateTool(), callServiceTool(), listServicesTool()];
  },
  selfTest(ctx) {
    return timedTest(async () => {
      const r = await ha<{ message?: string }>(ctx, "/", { timeoutMs: 8000 });
      return r?.message ?? "API reachable";
    });
  },
};
