// Capability library (roadmap 6a): built-in protocol templates shipped as
// ./library/*.json. Installing one renders `{{params.<key>}}` into the
// definition/trigger and saves a DRAFT protocol through the normal
// propose → debrief flow, so the owner still approves before anything runs.
import fs from "node:fs";
import path from "node:path";
import { CapabilityTemplate, type Protocol } from "@jarvis/shared";
import * as mk2 from "../db/repo-mk2";
import { hostLog } from "../core/host";
import { ProtocolValidationError, parseDefinition, parseTrigger } from "./normalize";
import { announceDraft } from "./debrief";

export const LIBRARY_DIR = path.join(import.meta.dir, "library");
type ParamValue = string | number | boolean;
const PARAM_RE = /\{\{\s*params\.([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g;
const SINGLE_PARAM_RE = /^\{\{\s*params\.([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}$/;

let cache: CapabilityTemplate[] | null = null;

/** Parse + validate one template object (exported for tests). */
export function parseTemplate(raw: unknown, origin = "template"): CapabilityTemplate {
  const parsed = CapabilityTemplate.safeParse(raw);
  if (!parsed.success) {
    throw new ProtocolValidationError(`invalid capability template ${origin}`, parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  }
  const t = parsed.data;
  // The definition must be a valid protocol once params are rendered with their defaults.
  const rendered = renderTemplate(t, {});
  parseDefinition(rendered.definition);
  parseTrigger(rendered.trigger);
  return t;
}

/** Load every *.json in `dir` (default: the built-in library). Invalid files are logged and skipped. */
export function loadLibrary(dir = LIBRARY_DIR, opts: { force?: boolean } = {}): CapabilityTemplate[] {
  if (dir === LIBRARY_DIR && cache && !opts.force) return cache;
  const out: CapabilityTemplate[] = [];
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch (e) {
    hostLog("protocols", "warn", `capability library unreadable at ${dir}`, { error: e });
  }
  for (const f of files) {
    try {
      out.push(parseTemplate(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")), f));
    } catch (e) {
      hostLog("protocols", "warn", `skipping capability template ${f}`, { error: (e as Error).message });
    }
  }
  if (dir === LIBRARY_DIR) cache = out;
  return out;
}

export function listCapabilities(): CapabilityTemplate[] {
  return loadLibrary();
}

export function getCapability(id: string): CapabilityTemplate | null {
  return loadLibrary().find((t) => t.id === id) ?? null;
}

/** Merge caller params over template defaults; unknown keys are rejected. */
export function resolveParams(t: CapabilityTemplate, params: Record<string, ParamValue> = {}): Record<string, ParamValue> {
  const known = new Set(t.params.map((p) => p.key));
  const unknown = Object.keys(params).filter((k) => !known.has(k));
  if (unknown.length) throw new ProtocolValidationError(`unknown param(s): ${unknown.join(", ")}`, unknown.map((k) => ({ path: `params.${k}`, message: "not declared by the template" })));
  const out: Record<string, ParamValue> = {};
  for (const p of t.params) {
    const v = params[p.key] ?? p.default;
    if (v === undefined) throw new ProtocolValidationError(`param "${p.key}" is required`, [{ path: `params.${p.key}`, message: "required (no default)" }]);
    out[p.key] = v;
  }
  return out;
}

/** Replace `{{params.x}}` everywhere; a string that is exactly one placeholder takes the param's raw type. Other `{{…}}` are left for the runner. */
export function renderParams<T>(value: T, params: Record<string, ParamValue>): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const single = SINGLE_PARAM_RE.exec(v);
      if (single && single[1]! in params) return params[single[1]!];
      return v.replace(PARAM_RE, (m, key: string) => (key in params ? String(params[key]) : m));
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

export function renderTemplate(t: CapabilityTemplate, params: Record<string, ParamValue>) {
  const p = resolveParams(t, params);
  return { params: p, definition: renderParams(t.definition, p), trigger: renderParams(t.trigger ?? { type: "manual" }, p), goal: renderParams(t.goal, p) };
}

export interface InstallOptions {
  params?: Record<string, ParamValue>;
  createdBy?: Protocol["createdBy"];
  conversationId?: string;
}

/** Render + save as a draft and announce the debrief. Throws ProtocolValidationError. */
export function installCapability(id: string, opts: InstallOptions = {}): { protocol: Protocol; touches: string[]; riskSummary: string } {
  const t = getCapability(id);
  if (!t) throw new ProtocolValidationError(`no capability template "${id}"`, [{ path: "id", message: `unknown template; one of ${loadLibrary().map((x) => x.id).join(", ")}` }]);
  const rendered = renderTemplate(t, opts.params ?? {});
  const definition = parseDefinition(rendered.definition);
  const trigger = parseTrigger(rendered.trigger);
  const defWithMeta = { ...definition, meta: { ...(definition.meta ?? {}), touches: t.touches, riskSummary: t.riskSummary, templateId: t.id, params: rendered.params } } as typeof definition;
  const protocol = mk2.createProtocol({
    name: t.name,
    goal: rendered.goal,
    definition: defWithMeta,
    trigger,
    policy: t.policy,
    status: "draft",
    createdBy: opts.createdBy ?? "user",
    report: t.report,
  });
  announceDraft(protocol, t.touches, t.riskSummary, opts.conversationId);
  hostLog("protocols", "info", `capability "${t.id}" installed as draft protocol ${protocol.id}`);
  return { protocol, touches: t.touches, riskSummary: t.riskSummary };
}
