// Pure helpers for rendering Protocols (used by the Debrief card, /protocols
// and the dashboard). No React.
import type { Protocol, ProtocolDefinition, ProtocolTrigger, ProtocolStep, ProtocolStatus } from "@jarvis/shared";

export function triggerSummary(t: ProtocolTrigger | undefined | null): string {
  if (!t) return "manual";
  switch (t.type) {
    case "manual":
      return "Manual";
    case "cron":
      return `Cron ${t.expr}${describeCron(t.expr) ? ` — ${describeCron(t.expr)}` : ""}`;
    case "interval":
      return `Every ${humanMs(t.everyMs)}`;
    case "event":
      return `On ${t.eventType}${t.filter && Object.keys(t.filter).length ? ` (${Object.keys(t.filter).length} filter${Object.keys(t.filter).length === 1 ? "" : "s"})` : ""}`;
    default:
      return "Unknown";
  }
}

export function humanMs(ms: number): string {
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000} day${ms / 86_400_000 === 1 ? "" : "s"}`;
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000} hour${ms / 3_600_000 === 1 ? "" : "s"}`;
  if (ms % 60_000 === 0) return `${ms / 60_000} min`;
  return `${Math.round(ms / 1000)}s`;
}

/** Best-effort English for the common 5-field cron shapes. */
export function describeCron(expr: string): string {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return "";
  const [min, hour, dom, mon, dow] = parts;
  const time = (h: string, m: string) => {
    const hh = parseInt(h, 10);
    const mm = parseInt(m, 10);
    if (Number.isNaN(hh) || Number.isNaN(mm)) return "";
    return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  };
  if (min === "*" && hour === "*") return "every minute";
  if (/^\*\/\d+$/.test(min) && hour === "*") return `every ${min.slice(2)} min`;
  if (/^\d+$/.test(min) && hour === "*") return `hourly at :${min.padStart(2, "0")}`;
  if (/^\d+$/.test(min) && /^\d+$/.test(hour)) {
    const t = time(hour, min);
    if (dom === "*" && mon === "*" && dow === "*") return `daily at ${t}`;
    if (dom === "*" && mon === "*" && dow === "1-5") return `weekdays at ${t}`;
    if (dom === "*" && mon === "*" && dow === "0,6") return `weekends at ${t}`;
    if (dom === "*" && mon === "*" && /^\d$/.test(dow)) return `${DOW[parseInt(dow, 10)] ?? "day " + dow}s at ${t}`;
    if (/^\d+$/.test(dom) && mon === "*" && dow === "*") return `monthly on day ${dom} at ${t}`;
  }
  return "";
}
const DOW = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function stepsOf(def: ProtocolDefinition | undefined | null): ProtocolStep[] {
  if (!def || def.kind !== "toolchain") return [];
  return def.steps ?? [];
}

export function isToolStep(s: ProtocolStep): s is Extract<ProtocolStep, { tool: string }> {
  return typeof (s as { tool?: unknown }).tool === "string";
}

/** Human one-liner for a step. */
export function stepLabel(s: ProtocolStep): string {
  if (isToolStep(s)) return s.tool;
  return `agent: ${(s as { agent: { goal: string } }).agent.goal}`;
}

/** What the protocol touches (from `definition.meta.touches` if the agent wrote it,
 *  else derived from tool names). */
export function touchesOf(def: ProtocolDefinition | undefined | null): string[] {
  const meta = (def as { meta?: Record<string, unknown> } | null)?.meta;
  const t = meta?.touches;
  if (Array.isArray(t)) return t.map(String);
  if (typeof t === "string") return [t];
  const names = new Set<string>();
  for (const s of stepsOf(def)) if (isToolStep(s)) names.add(s.tool.split("_")[0]);
  return [...names];
}

export function riskSummaryOf(def: ProtocolDefinition | undefined | null): string | null {
  const meta = (def as { meta?: Record<string, unknown> } | null)?.meta;
  const r = meta?.riskSummary ?? meta?.risk;
  return typeof r === "string" && r ? r : null;
}

export const STATUS_TONE: Record<ProtocolStatus, "emerald" | "amber" | "zinc" | "indigo"> = {
  active: "emerald",
  paused: "amber",
  archived: "zinc",
  draft: "indigo",
};

/** Validate a definition typed into the JSON editor. Returns the parsed object or an error. */
export function validateDefinitionJson(text: string): { ok: true; value: ProtocolDefinition } | { ok: false; error: string } {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: `Invalid JSON: ${(e as Error).message}` };
  }
  if (!v || typeof v !== "object") return { ok: false, error: "Definition must be an object" };
  const d = v as Record<string, unknown>;
  if (d.kind === "toolchain") {
    if (!Array.isArray(d.steps) || d.steps.length === 0) return { ok: false, error: "toolchain needs a non-empty `steps` array" };
    for (const [i, s] of (d.steps as unknown[]).entries()) {
      if (!s || typeof s !== "object") return { ok: false, error: `step ${i + 1} must be an object` };
      const st = s as Record<string, unknown>;
      if (typeof st.id !== "string" || !st.id) return { ok: false, error: `step ${i + 1} needs an \`id\`` };
      const hasTool = typeof st.tool === "string" && st.tool;
      const hasAgent = st.agent && typeof st.agent === "object" && typeof (st.agent as any).goal === "string";
      if (!hasTool && !hasAgent) return { ok: false, error: `step "${st.id}" needs \`tool\` or \`agent.goal\`` };
      if (st.onError !== undefined && st.onError !== "stop" && st.onError !== "continue")
        return { ok: false, error: `step "${st.id}": onError must be stop|continue` };
    }
    return { ok: true, value: v as ProtocolDefinition };
  }
  if (d.kind === "script") {
    if (typeof d.source !== "string" || !d.source) return { ok: false, error: "script needs a `source` string" };
    return { ok: true, value: v as ProtocolDefinition };
  }
  return { ok: false, error: "`kind` must be \"toolchain\" or \"script\"" };
}

export function sortProtocols(list: Protocol[]): Protocol[] {
  const order: Record<ProtocolStatus, number> = { draft: 0, active: 1, paused: 2, archived: 3 };
  return [...list].sort((a, b) => order[a.status] - order[b.status] || b.updatedAt - a.updatedAt);
}

/** Fold a WS `protocol_status` global (`{ protocol, deleted? }`) into a protocol list.
 *  Returns `null` when the payload has no protocol id (caller should refetch). */
export function applyProtocolStatus(list: Protocol[] | null | undefined, data: unknown): Protocol[] | null {
  const d = data as { protocol?: Partial<Protocol>; deleted?: boolean } | undefined;
  const p = d?.protocol;
  if (!p || typeof p.id !== "string" || !p.id) return null;
  const rest = (list ?? []).filter((x) => x.id !== p.id);
  return d?.deleted ? rest : [p as Protocol, ...rest];
}
