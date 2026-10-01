// Shared helpers for the daemon's host connectors (tasks, crm, claude_code,
// google, apple_health, connectors_meta, mcp_meta). Mirrors the shape of
// packages/connectors/_util (not exported from that package) so every host tool
// has the same model-friendly failure behaviour: input re-validated through the
// zod schema, thrown errors → `isError` results, text capped.
import type { z } from "zod/v4";
import type { ConnectorStatus, Tool, ToolContext, ToolResult, ToolRisk } from "@jarvis/core";

/** Keep tool text under the model budget the core contract asks for. */
export const MODEL_TEXT_CAP = 20_000;

export function capText(text: string, max: number = MODEL_TEXT_CAP): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 40)}\n…(truncated, ${text.length} chars total)`;
}

export function firstLine(s: string, max = 120): string {
  const line = (s ?? "").split("\n").find((l) => l.trim().length > 0) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function textResult(text: string, summary?: string): ToolResult {
  const t = capText(text);
  return { content: [{ type: "text", text: t }], summary: summary ?? firstLine(t) };
}

export function jsonResult(value: unknown, summary?: string): ToolResult {
  return { content: [{ type: "json", value }], summary };
}

export function errorResult(message: string, summary?: string): ToolResult {
  return { content: [{ type: "text", text: capText(message) }], isError: true, summary: summary ?? firstLine(message) };
}

/** Error → message without leaking stack traces to the model. */
export function errMessage(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

export interface DefineToolSpec<S extends z.ZodType> {
  name: string;
  description: string;
  inputSchema: S;
  risk: ToolRisk;
  hidden?: boolean;
  run(ctx: ToolContext, input: z.output<S>): Promise<ToolResult> | ToolResult;
}

/**
 * Build a Tool whose `run` (1) re-validates the input (direct REST/protocol
 * callers may skip the agent loop), (2) applies schema defaults and (3) turns
 * any thrown error into an `isError` ToolResult.
 */
export function defineTool<S extends z.ZodType>(spec: DefineToolSpec<S>): Tool<z.output<S>> {
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema as unknown as z.ZodType<z.output<S>>,
    risk: spec.risk,
    hidden: spec.hidden,
    async run(ctx, rawInput) {
      const parsed = spec.inputSchema.safeParse(rawInput ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
        return errorResult(`Invalid input for ${spec.name}: ${issues}`);
      }
      try {
        return await spec.run(ctx, parsed.data as z.output<S>);
      } catch (e) {
        const msg = errMessage(e);
        ctx.log("warn", `${spec.name} failed`, { error: msg });
        return errorResult(`${spec.name} failed: ${msg}`);
      }
    },
  };
}

export const ready = (detail?: string): ConnectorStatus => ({ state: "ready", ...(detail ? { detail } : {}) });
export const needsSetup = (detail: string, missing: string[] = []): ConnectorStatus => ({ state: "needs_setup", detail, missing });
export const unavailable = (detail: string): ConnectorStatus => ({ state: "unavailable", detail });
export const errorStatus = (detail: string): ConnectorStatus => ({ state: "error", detail });

/** Accepts epoch ms, epoch seconds, ISO strings and `YYYY-MM-DD`; returns epoch ms or null. */
export function parseWhen(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e11 ? v * 1000 : v;
  if (typeof v === "string") {
    const s = v.trim();
    if (/^\d{10,13}$/.test(s)) return parseWhen(Number(s));
    const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T09:00:00` : s);
    return Number.isNaN(d.getTime()) ? null : d.getTime();
  }
  return null;
}

export function fmtWhen(ms: number | null | undefined, tz?: string): string {
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleString("en-GB", { timeZone: tz, dateStyle: "medium", timeStyle: "short" });
  } catch {
    return new Date(ms).toISOString();
  }
}

export function userTz(ctx: Pick<ToolContext, "getSetting">): string | undefined {
  const tz = ctx.getSetting<unknown>("timezone", null);
  return typeof tz === "string" && tz ? tz : undefined;
}

export function clampInt(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/** Case-insensitive substring match across a record's string fields. */
export function matchesQuery(rec: Record<string, unknown>, q: string | undefined, fields: string[]): boolean {
  if (!q || !q.trim()) return true;
  const needle = q.trim().toLowerCase();
  return fields.some((f) => {
    const v = rec[f];
    if (typeof v === "string") return v.toLowerCase().includes(needle);
    if (Array.isArray(v)) return v.some((x) => typeof x === "string" && x.toLowerCase().includes(needle));
    return false;
  });
}

/** Resolve an id prefix (≥ 6 chars) or exact id against a list; throws on ambiguity. */
export function resolveId<T extends { id: string }>(items: T[], idOrPrefix: string, what: string): T {
  const key = idOrPrefix.trim();
  const exact = items.find((t) => t.id === key);
  if (exact) return exact;
  if (key.length >= 6) {
    const hits = items.filter((t) => t.id.startsWith(key));
    if (hits.length === 1) return hits[0]!;
    if (hits.length > 1) throw new Error(`${what} id prefix "${key}" is ambiguous (${hits.length} matches)`);
  }
  throw new Error(`${what} "${key}" not found`);
}
