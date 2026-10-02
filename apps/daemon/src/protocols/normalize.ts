// Normalises the looser shapes the model (or an older client) may hand us into
// the wire contract in @jarvis/shared (protocols.ts), then validates with it.
//
//   definition: {code, timeoutSec}         → {kind:"script", source, timeoutMs}
//               {steps:[...]}              → {kind:"toolchain", steps}
//   trigger:    {type:"cron", cron}        → {type:"cron", expr}
//               {type:"interval", everyMinutes} → {type:"interval", everyMs}
//
// Everything already in wire shape passes through untouched.
import {
  ProtocolDefinition,
  ProtocolTrigger,
  type ProtocolDefinition as ProtocolDefinitionT,
  type ProtocolKind,
  type ProtocolTrigger as ProtocolTriggerT,
} from "@jarvis/shared";
import { isValidCron } from "@jarvis/core";

export class ProtocolValidationError extends Error {
  constructor(
    message: string,
    public readonly issues: { path: string; message: string }[] = [],
  ) {
    super(message);
    this.name = "ProtocolValidationError";
  }
}

type Rec = Record<string, unknown>;

const isRec = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v);

/** Rewrites model-friendly aliases into the wire shape. Does not validate. */
export function normalizeDefinition(raw: unknown, kindHint?: ProtocolKind | string): unknown {
  if (!isRec(raw)) return raw;
  const d: Rec = { ...raw };
  // Explicit kind wins; then the shape when it is unambiguous (steps xor code/source), so an
  // update that hands us `{code}` for a toolchain converts it; the hint only breaks ties.
  const looksToolchain = Array.isArray(d.steps);
  const looksScript = typeof d.code === "string" || typeof d.source === "string";
  const inferred = looksToolchain && !looksScript ? "toolchain" : looksScript && !looksToolchain ? "script" : undefined;
  const kind = (d.kind as string | undefined) ?? inferred ?? kindHint;
  if (kind) d.kind = kind;
  if (kind === "script") {
    if (d.source === undefined && typeof d.code === "string") d.source = d.code;
    delete d.code;
    if (d.timeoutMs === undefined && typeof d.timeoutSec === "number" && Number.isFinite(d.timeoutSec)) {
      d.timeoutMs = Math.round(d.timeoutSec * 1000);
    }
    delete d.timeoutSec;
  }
  if (kind === "toolchain" && Array.isArray(d.steps)) {
    d.steps = d.steps.map((s) => {
      if (!isRec(s)) return s;
      const step: Rec = { ...s };
      // `{id, agent: "goal text"}` → `{id, agent: {goal}}`
      if (typeof step.agent === "string") step.agent = { goal: step.agent };
      if (step.input === undefined && step.tool !== undefined) step.input = {};
      return step;
    });
  }
  return d;
}

/** Rewrites trigger aliases into the wire shape. Does not validate. */
export function normalizeTrigger(raw: unknown): unknown {
  if (raw === undefined || raw === null) return { type: "manual" };
  if (typeof raw === "string") {
    // "manual" | "* * * * *" | "every 15m" are too ambiguous; only accept the bare type names.
    return { type: raw };
  }
  if (!isRec(raw)) return raw;
  const t: Rec = { ...raw };
  if (t.type === "cron") {
    if (t.expr === undefined && typeof t.cron === "string") t.expr = t.cron;
    if (t.expr === undefined && typeof t.expression === "string") t.expr = t.expression;
    delete t.cron;
    delete t.expression;
    delete t.eventType;
    delete t.filter;
    delete t.everyMinutes;
    delete t.everyMs;
  } else if (t.type === "interval") {
    if (t.everyMs === undefined && typeof t.everyMinutes === "number" && Number.isFinite(t.everyMinutes)) {
      t.everyMs = Math.round(t.everyMinutes * 60_000);
    }
    delete t.everyMinutes;
    delete t.cron;
    delete t.expr;
    delete t.eventType;
    delete t.filter;
  } else if (t.type === "event") {
    if (t.eventType === undefined && typeof t.event === "string") t.eventType = t.event;
    delete t.event;
    delete t.cron;
    delete t.expr;
    delete t.everyMinutes;
    delete t.everyMs;
    if (t.filter !== undefined && !isRec(t.filter)) delete t.filter;
  } else if (t.type === "manual") {
    return { type: "manual" };
  }
  return t;
}

function issuesOf(err: { issues: { path: (string | number)[]; message: string }[] }) {
  return err.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

/** Normalise + validate a definition. Throws ProtocolValidationError. */
export function parseDefinition(raw: unknown, kindHint?: ProtocolKind | string): ProtocolDefinitionT {
  const parsed = ProtocolDefinition.safeParse(normalizeDefinition(raw, kindHint));
  if (!parsed.success) throw new ProtocolValidationError("invalid protocol definition", issuesOf(parsed.error));
  const def = parsed.data;
  if (def.kind === "toolchain") {
    const seen = new Set<string>();
    for (const s of def.steps) {
      if (seen.has(s.id)) throw new ProtocolValidationError(`duplicate step id "${s.id}"`, [{ path: "steps", message: `duplicate step id "${s.id}"` }]);
      seen.add(s.id);
    }
  }
  return def;
}

/** Normalise + validate a trigger (incl. cron syntax). Throws ProtocolValidationError. */
export function parseTrigger(raw: unknown): ProtocolTriggerT {
  const parsed = ProtocolTrigger.safeParse(normalizeTrigger(raw));
  if (!parsed.success) throw new ProtocolValidationError("invalid protocol trigger", issuesOf(parsed.error));
  const trig = parsed.data;
  if (trig.type === "cron" && !isValidCron(trig.expr)) {
    throw new ProtocolValidationError(`invalid cron expression "${trig.expr}"`, [{ path: "trigger.expr", message: "expected 5 cron fields (min hour dom month dow) or an @alias" }]);
  }
  return trig;
}

/** Human one-liner for a trigger (debriefs, context block). */
export function describeTrigger(trigger: ProtocolTriggerT | unknown): string {
  if (!isRec(trigger)) return "manual";
  switch (trigger.type) {
    case "cron":
      return `cron ${String(trigger.expr ?? "")}`.trim();
    case "interval": {
      const ms = Number(trigger.everyMs ?? 0);
      const min = Math.round(ms / 60_000);
      return min >= 60 && min % 60 === 0 ? `every ${min / 60} h` : `every ${min} min`;
    }
    case "event":
      return `on event ${String(trigger.eventType ?? "*")}${isRec(trigger.filter) && Object.keys(trigger.filter).length ? ` (filtered)` : ""}`;
    default:
      return "manual";
  }
}
