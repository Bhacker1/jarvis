// Shared helpers for the productivity / comms / business / health connector
// groups and the chat channels. Intentionally self-contained (only depends on
// the stable `sys-result` + `web-fetch` helpers) so these groups move together.
//
//   requireSecret / requireSetting — read a credential or explain exactly what is missing
//   credentialStatus(ctx, reqs)    — ready | needs_setup with the missing keys spelled out
//   apiRequest(url, opts)          — JSON-aware fetch with timeout, auth header and a
//                                    readable ApiError (status + server message, no secrets)
//   splitText(text, max)           — chunk long text on paragraph/line/space boundaries
//   maskId(id)                     — mask an identifier for logs ("•••1234")
//   fmtWhen(iso, tz)               — compact local timestamp for model-facing text
//
// Nothing here logs; callers decide what is safe to log (never secrets).
import type { ConnectorContext, ConnectorRequirement, ConnectorStatus, SelfTestResult, ToolContext } from "@jarvis/core";
import { webFetch, WebFetchError } from "./web-fetch";

export { defineTool, textResult, jsonResult, errorResult, errMessage, firstLine } from "./sys-result";
export { webFetch, WebFetchError } from "./web-fetch";

/** Either context flavour — status()/tools() get slightly different shapes. */
export type AnyCtx = ToolContext | ConnectorContext;
/** The smallest context slice most helpers need. */
export type CredCtx = Pick<AnyCtx, "getSecret" | "getSetting">;

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------
/** Non-empty trimmed string setting, or null. */
export function settingString(ctx: CredCtx, key: string): string | null {
  const v = ctx.getSetting<unknown>(key, null);
  if (typeof v === "string" && v.trim()) return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

/** Secret first, then setting (users paste some values in either place). Never log the result. */
export function secretOrSetting(ctx: CredCtx, key: string): string | null {
  const s = ctx.getSecret(key);
  if (typeof s === "string" && s.trim()) return s.trim();
  return settingString(ctx, key);
}

export class MissingCredentialError extends Error {
  constructor(public readonly key: string, message: string) {
    super(message);
    this.name = "MissingCredentialError";
  }
}

/** Read a required secret or throw a model-readable explanation of what to paste where. */
export function requireSecret(ctx: CredCtx, key: string, hint: string): string {
  const v = secretOrSetting(ctx, key);
  if (!v) throw new MissingCredentialError(key, `Missing secret \`${key}\`. ${hint}`);
  return v;
}

/** Read a required setting (non-secret) or throw. */
export function requireSetting(ctx: CredCtx, key: string, hint: string): string {
  const v = settingString(ctx, key) ?? secretOrSetting(ctx, key);
  if (!v) throw new MissingCredentialError(key, `Missing setting \`${key}\`. ${hint}`);
  return v;
}

/** Which non-optional secret/setting requirements are absent. */
export function missingRequirements(ctx: CredCtx, reqs: readonly ConnectorRequirement[]): ConnectorRequirement[] {
  return reqs.filter((r) => {
    if (r.optional) return false;
    if (r.kind === "secret") return !secretOrSetting(ctx, r.key);
    if (r.kind === "setting") return !settingString(ctx, r.key) && !secretOrSetting(ctx, r.key);
    return false; // permission/binary/oauth are checked by the connector itself
  });
}

/** "Telegram bot token (secret `telegram.botToken` — create one with @BotFather)". */
export function describeMissing(missing: readonly ConnectorRequirement[]): string {
  return missing.map((r) => `${r.label} (${r.kind} \`${r.key}\`${r.help ? ` — ${r.help}` : ""})`).join("; ");
}

/**
 * Standard status for credential-only connectors: ready when every required
 * secret/setting is present, otherwise needs_setup naming each missing key.
 */
export function credentialStatus(ctx: CredCtx, reqs: readonly ConnectorRequirement[], readyDetail = "Credentials present."): ConnectorStatus {
  const missing = missingRequirements(ctx, reqs);
  if (!missing.length) return { state: "ready", detail: readyDetail };
  return { state: "needs_setup", detail: `Missing: ${describeMissing(missing)}`, missing: missing.map((r) => r.key) };
}

export function ready(detail?: string): ConnectorStatus {
  return { state: "ready", detail };
}
export function needsSetup(detail: string, missing: string[] = []): ConnectorStatus {
  return { state: "needs_setup", detail, missing };
}
export function unavailable(detail: string): ConnectorStatus {
  return { state: "unavailable", detail };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
export class ApiError extends Error {
  constructor(
    public readonly service: string,
    public readonly status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ApiRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  /** Object → JSON body (content-type set); string → sent verbatim; URLSearchParams → form-encoded. */
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Service label used in error messages, e.g. "Notion". */
  service?: string;
  /** Treat these non-2xx statuses as success (e.g. 404 lookups). */
  okStatuses?: number[];
}

export interface ApiResponse<T = unknown> {
  status: number;
  ok: boolean;
  headers: Headers;
  /** Parsed JSON when the body was JSON, else undefined. */
  json: T | undefined;
  text: string;
}

function pickServerMessage(json: unknown, text: string): string {
  if (json && typeof json === "object") {
    const j = json as Record<string, unknown>;
    const candidates = [
      j.message,
      (j.error as Record<string, unknown> | undefined)?.message,
      typeof j.error === "string" ? j.error : undefined,
      j.error_description,
      j.detail,
      Array.isArray(j.errorMessages) ? (j.errorMessages as unknown[]).join("; ") : undefined,
      Array.isArray(j.errors) ? (j.errors as unknown[]).map((e) => (typeof e === "string" ? e : (e as Record<string, unknown>)?.message ?? JSON.stringify(e))).join("; ") : undefined,
      j.object === "error" ? j.code : undefined,
    ];
    for (const c of candidates) if (typeof c === "string" && c.trim()) return c.trim().slice(0, 400);
  }
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  return t ? t.slice(0, 300) : "";
}

function statusHint(status: number): string {
  if (status === 401) return "unauthorised — the token is missing, expired or wrong";
  if (status === 403) return "forbidden — the token lacks the required scope/permission";
  if (status === 404) return "not found";
  if (status === 429) return "rate limited — try again shortly";
  if (status >= 500) return "server error on their side";
  return `HTTP ${status}`;
}

/**
 * Fetch JSON APIs with a timeout. Throws ApiError for non-2xx (unless listed in
 * okStatuses) with the server's own message when it has one; never includes
 * request headers (tokens) in the error.
 */
export async function apiRequest<T = unknown>(url: string, opts: ApiRequestOptions = {}): Promise<ApiResponse<T>> {
  const service = opts.service ?? safeHost(url);
  const u = new URL(url);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v === undefined || v === null || v === "") continue;
    u.searchParams.set(k, String(v));
  }
  const headers: Record<string, string> = { accept: "application/json", ...(opts.headers ?? {}) };
  let body: string | undefined;
  if (opts.body instanceof URLSearchParams) {
    body = opts.body.toString();
    headers["content-type"] ??= "application/x-www-form-urlencoded";
  } else if (typeof opts.body === "string") {
    body = opts.body;
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["content-type"] ??= "application/json";
  }
  let res;
  try {
    res = await webFetch(u.toString(), { method: opts.method ?? (body !== undefined ? "POST" : "GET"), headers, body, timeoutMs: opts.timeoutMs ?? 20_000, signal: opts.signal });
  } catch (e) {
    if (e instanceof WebFetchError) throw new ApiError(service, 0, `${service}: ${e.message}`);
    throw new ApiError(service, 0, `${service}: ${e instanceof Error ? e.message : String(e)}`);
  }
  let json: T | undefined;
  if (res.text && /json/i.test(res.contentType || "")) {
    try {
      json = JSON.parse(res.text) as T;
    } catch {
      json = undefined;
    }
  } else if (res.text && (res.text.startsWith("{") || res.text.startsWith("["))) {
    try {
      json = JSON.parse(res.text) as T;
    } catch {
      json = undefined;
    }
  }
  const ok = res.ok || (opts.okStatuses ?? []).includes(res.status);
  if (!ok) {
    const msg = pickServerMessage(json, res.text);
    throw new ApiError(service, res.status, `${service} answered ${statusHint(res.status)}${msg ? `: ${msg}` : ""}`, json ?? res.text);
  }
  return { status: res.status, ok: true, headers: res.headers, json, text: res.text };
}

export function safeHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

export function bearer(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...extra };
}

export function basicAuth(user: string, pass: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`, ...extra };
}

/** Time a probe and shape it as a SelfTestResult; errors become ok:false with the message. */
export async function timedTest(fn: () => Promise<string>): Promise<SelfTestResult> {
  const started = Date.now();
  try {
    const detail = await fn();
    return { ok: true, detail, durationMs: Date.now() - started };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e), durationMs: Date.now() - started };
  }
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------
/**
 * Split text into chunks of at most `max` characters, preferring to break at a
 * blank line, then a newline, then a space; falls back to a hard cut. Never
 * returns empty chunks; an empty input yields []. Chunks are trimmed of the
 * break character only (interior whitespace is preserved).
 */
export function splitText(text: string, max: number): string[] {
  const s = String(text ?? "");
  if (!s.trim()) return [];
  const limit = Math.max(1, Math.floor(max));
  if (s.length <= limit) return [s];
  const out: string[] = [];
  let rest = s;
  while (rest.length > limit) {
    const window = rest.slice(0, limit + 1);
    let cut = -1;
    const para = window.lastIndexOf("\n\n");
    if (para >= Math.floor(limit * 0.4)) cut = para;
    if (cut < 0) {
      const nl = window.lastIndexOf("\n");
      if (nl >= Math.floor(limit * 0.4)) cut = nl;
    }
    if (cut < 0) {
      const sp = window.lastIndexOf(" ");
      if (sp >= Math.floor(limit * 0.4)) cut = sp;
    }
    if (cut <= 0) cut = limit;
    const chunk = rest.slice(0, cut).replace(/\s+$/, "");
    if (chunk) out.push(chunk);
    rest = rest.slice(cut).replace(/^\s+/, "");
  }
  if (rest) out.push(rest);
  return out;
}

/** Mask an identifier for logs: keep the last 4 characters. */
export function maskId(id: string | number | null | undefined): string {
  const s = String(id ?? "");
  if (!s) return "(none)";
  if (s.length <= 4) return "••••";
  return `•••${s.slice(-4)}`;
}

/** Compact local time for the model: "Oct 1, 9:15 AM". Invalid → the raw value. */
export function fmtWhen(v: unknown, tz?: string): string {
  if (v === null || v === undefined || v === "") return "";
  const d = typeof v === "number" ? new Date(v < 1e11 ? v * 1000 : v) : new Date(String(v));
  if (Number.isNaN(d.getTime())) return String(v);
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    return `${get("month")} ${get("day")}, ${get("hour")}:${get("minute")} ${get("dayPeriod")}`.replace(/\s+$/, "");
  } catch {
    return d.toISOString();
  }
}

/** YYYY-MM-DD in a timezone (default: local). */
export function isoDate(d: Date = new Date(), tz?: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    return `${get("year")}-${get("month")}-${get("day")}`;
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

export function daysAgo(n: number, from: Date = new Date()): Date {
  return new Date(from.getTime() - n * 86_400_000);
}

/** User timezone setting with a sane fallback. */
export function userTz(ctx: CredCtx): string {
  return settingString(ctx, "user.timezone") ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Clamp an integer into [min,max] with a default for undefined/NaN. */
export function clampInt(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "string" ? Number(v) : (v as number);
  if (typeof n !== "number" || !Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** Plain-text one-liner from any value (strings pass through, objects are JSON). */
export function oneLine(v: unknown, max = 200): string {
  const s = typeof v === "string" ? v : v === null || v === undefined ? "" : JSON.stringify(v);
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Reduce markdown to readable plain text for channels that render none
 * (Telegram plain mode, iMessage, SMS, notifications): strips emphasis markers,
 * heading hashes, code fences and link syntax while keeping the words.
 */
export function plainify(md: string): string {
  let s = String(md ?? "");
  s = s.replace(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g, (_m, code: string) => code.replace(/\s+$/, ""));
  s = s.replace(/^#{1,6}\s+/gm, "");
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/__([^_\n]+)__/g, "$1");
  s = s.replace(/(^|[^*\w])\*(\S(?:[^*\n]*\S)?)\*(?=[^*\w]|$)/g, "$1$2").replace(/(^|[^_\w])_(\S(?:[^_\n]*\S)?)_(?=[^_\w]|$)/g, "$1$2");
  s = s.replace(/`([^`\n]+)`/g, "$1");
  s = s.replace(/!?\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => (label.trim() === url.trim() ? url : `${label} (${url})`));
  s = s.replace(/^\s*[-*+]\s+/gm, "• ").replace(/^>\s?/gm, "");
  return s.replace(/\n{3,}/g, "\n\n").trim();
}
