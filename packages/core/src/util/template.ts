// Tiny, safe mustache-ish templating used by Protocols (spec §8):
//   {{steps.<id>.output}}   output of an earlier step
//   {{event.<path>}}        the triggering JarvisEvent
//   {{now}}                 ISO timestamp (scope.now or the current time)
// Missing paths render as "" and never throw. Objects/arrays are JSON-encoded.
// No logic, no helpers, no code execution — by design.

export interface TemplateScope {
  /** `steps.<id>` → whatever the runner stored for that step (usually `{ output }`). */
  steps?: Record<string, unknown>;
  /** The triggering event (JarvisEvent or anything JSON-ish). */
  event?: unknown;
  /** Override for `{{now}}`; defaults to `new Date().toISOString()` at render time. */
  now?: string | Date;
  /** Any extra roots a host wants to expose (e.g. `protocol`, `env`). */
  [root: string]: unknown;
}

const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;
const SINGLE_PLACEHOLDER = /^\{\{\s*([^{}]*?)\s*\}\}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Split a dotted/bracketed path into segments. Supports `a.b.c`, `a[0].b`,
 * `a["key with spaces"]`, `a.0.b`. Returns null for malformed paths.
 */
export function parsePath(path: string): string[] | null {
  const segs: string[] = [];
  let i = 0;
  const s = path.trim();
  if (!s) return null;
  while (i < s.length) {
    const ch = s[i]!;
    if (ch === ".") {
      i++;
      continue;
    }
    if (ch === "[") {
      const close = s.indexOf("]", i);
      if (close < 0) return null;
      let inner = s.slice(i + 1, close).trim();
      if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
        inner = inner.slice(1, -1);
      }
      if (!inner) return null;
      segs.push(inner);
      i = close + 1;
      continue;
    }
    let j = i;
    while (j < s.length && s[j] !== "." && s[j] !== "[") j++;
    segs.push(s.slice(i, j));
    i = j;
  }
  return segs.length ? segs : null;
}

/** Walk `root` along `segments`; returns undefined for any missing/forbidden hop. */
export function getPath(root: unknown, segments: string[]): unknown {
  let cur: unknown = root;
  for (const seg of segments) {
    if (FORBIDDEN_KEYS.has(seg)) return undefined;
    if (cur === null || cur === undefined) return undefined;
    if (typeof cur !== "object" && typeof cur !== "function") return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx)) return undefined;
      cur = cur[idx < 0 ? cur.length + idx : idx];
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/** Resolve one placeholder expression (without braces) against the scope. */
export function resolve(expr: string, scope: TemplateScope): unknown {
  const segments = parsePath(expr);
  if (!segments) return undefined;
  if (segments[0] === "now") {
    const base = scope.now instanceof Date ? scope.now.toISOString() : scope.now ?? new Date().toISOString();
    return segments.length === 1 ? base : undefined;
  }
  return getPath(scope, segments);
}

/** Convert a resolved value to its string form for interpolation. */
export function stringify(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (value instanceof Date) return value.toISOString();
  try {
    return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) ?? "";
  } catch {
    return String(value);
  }
}

/**
 * Render a template string. Every `{{path}}` is replaced by its stringified
 * value; unknown paths become "". Always returns a string.
 */
export function render(template: string, scope: TemplateScope = {}): string {
  if (typeof template !== "string") return stringify(template);
  if (!template.includes("{{")) return template;
  return template.replace(PLACEHOLDER, (_m, expr: string) => stringify(resolve(expr, scope)));
}

/** List the distinct placeholder expressions used in a template. */
export function placeholders(template: string): string[] {
  const out = new Set<string>();
  if (typeof template !== "string") return [];
  for (const m of template.matchAll(PLACEHOLDER)) if (m[1]!.trim()) out.add(m[1]!.trim());
  return [...out];
}

export interface RenderDeepOptions {
  /**
   * When a string consists of exactly one placeholder (e.g. `"{{steps.a.output}}"`),
   * substitute the raw resolved value instead of its string form so objects,
   * arrays, numbers and booleans flow between steps intact. Default true.
   */
  preserveTypes?: boolean;
  /** Guard against pathological nesting. Default 32. */
  maxDepth?: number;
}

/**
 * Recursively render every string inside an arbitrary JSON-ish value (tool
 * inputs). Objects and arrays are copied; non-string primitives pass through.
 */
export function renderDeep<T = unknown>(value: T, scope: TemplateScope = {}, opts: RenderDeepOptions = {}): T {
  const preserveTypes = opts.preserveTypes ?? true;
  const maxDepth = opts.maxDepth ?? 32;
  const seen = new WeakSet<object>();

  const walk = (v: unknown, depth: number): unknown => {
    if (depth > maxDepth) return v;
    if (typeof v === "string") {
      if (preserveTypes) {
        const single = SINGLE_PLACEHOLDER.exec(v);
        if (single) {
          const resolved = resolve(single[1]!, scope);
          return resolved === undefined || resolved === null ? "" : resolved;
        }
      }
      return render(v, scope);
    }
    if (v === null || typeof v !== "object") return v;
    if (seen.has(v)) return v; // cyclic: leave as is
    seen.add(v);
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (v instanceof Date) return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      out[k] = walk(x, depth + 1);
    }
    return out;
  };

  return walk(value, 0) as T;
}
