// Shared HTTP helpers for the web + data connectors.
//
// webFetch(url, opts)     — fetch with a hard timeout (default 15 s), a fixed
//                           User-Agent ("JARVIS/0.2"), redirect following and a
//                           byte cap on the body. Never throws on HTTP errors;
//                           throws WebFetchError only for network/timeout/cap
//                           failures so callers can turn it into a ToolResult.
// fetchText / fetchJson   — convenience wrappers that return the body or throw
//                           WebFetchError with a model-readable message.
// htmlToText(html)        — dependency-free HTML → readable text (drops
//                           script/style/nav noise, keeps headings, lists and
//                           paragraph breaks, decodes entities).
// extractTitle(html)      — <title> or og:title.
// textResult / jsonResult / errorResult — ToolResult builders.
//
// Nothing here logs; callers decide what is safe to log (never secrets).
import type { ToolResult } from "@jarvis/core";

export const USER_AGENT = "JARVIS/0.2";
/** Default wall-clock limit for a single request (spec: 15 s). */
export const DEFAULT_TIMEOUT_MS = 15_000;
/** Default cap on a response body (bytes). */
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
/** Default cap on model-facing text produced from a page (chars). */
export const DEFAULT_TEXT_CAP = 40_000;

export type WebFetchFailure = "timeout" | "network" | "too_large" | "aborted" | "invalid_url" | "http";

export class WebFetchError extends Error {
  constructor(
    public readonly kind: WebFetchFailure,
    message: string,
    public readonly status?: number,
    public readonly url?: string,
  ) {
    super(message);
    this.name = "WebFetchError";
  }
}

export interface WebFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** Hard wall-clock limit. Default 15 s. */
  timeoutMs?: number;
  /** Cap on the body in bytes. Default 2 MiB. Larger bodies are clipped and `truncated` is set. */
  maxBytes?: number;
  /** Cooperative cancellation. */
  signal?: AbortSignal;
  /** Override the User-Agent (some scrapers need a browser-like UA). */
  userAgent?: string;
  /** Follow redirects (default true). */
  redirect?: "follow" | "manual" | "error";
}

export interface WebFetchResponse {
  status: number;
  ok: boolean;
  url: string;
  headers: Headers;
  contentType: string;
  /** Raw body bytes (clipped at `maxBytes`). */
  bytes: Uint8Array;
  /** Body decoded as UTF-8 (lossy for binary content). */
  text: string;
  truncated: boolean;
  durationMs: number;
}

/** True for http(s) URLs that the URL parser accepts. */
export function isHttpUrl(u: string): boolean {
  try {
    const p = new URL(u);
    return p.protocol === "http:" || p.protocol === "https:";
  } catch {
    return false;
  }
}

/** Normalise a user-supplied URL: trims, adds https:// when the scheme is missing. */
export function normalizeUrl(input: string): string {
  const s = String(input ?? "").trim();
  if (!s) return s;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  return `https://${s}`;
}

async function readCapped(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      const room = maxBytes - size;
      if (value.byteLength > room) {
        if (room > 0) chunks.push(value.subarray(0, room));
        size += Math.max(0, room);
        truncated = true;
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
  const merged = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.byteLength;
  }
  return { bytes: merged, truncated };
}

/**
 * Fetch with timeout, UA and body cap. Resolves for every HTTP status (check
 * `ok`/`status`); throws WebFetchError for timeouts, network failures and bad URLs.
 */
export async function webFetch(url: string, opts: WebFetchOptions = {}): Promise<WebFetchResponse> {
  const target = normalizeUrl(url);
  if (!isHttpUrl(target)) throw new WebFetchError("invalid_url", `Not an http(s) URL: ${JSON.stringify(url)}`, undefined, target);
  const timeoutMs = Math.max(500, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxBytes = Math.max(1024, opts.maxBytes ?? DEFAULT_MAX_BYTES);

  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, timeoutMs);
  const onAbort = () => ac.abort();
  if (opts.signal) {
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }

  const headers: Record<string, string> = { "user-agent": opts.userAgent ?? USER_AGENT, accept: "*/*", ...lowerKeys(opts.headers ?? {}) };
  const started = Date.now();
  try {
    const res = await fetch(target, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body as BodyInit | undefined,
      redirect: opts.redirect ?? "follow",
      signal: ac.signal,
    });
    const { bytes, truncated } = await readCapped(res.body, maxBytes);
    const contentType = res.headers.get("content-type") ?? "";
    return {
      status: res.status,
      ok: res.ok,
      url: res.url || target,
      headers: res.headers,
      contentType,
      bytes,
      text: new TextDecoder("utf-8", { fatal: false }).decode(bytes),
      truncated,
      durationMs: Date.now() - started,
    };
  } catch (e) {
    if (timedOut) throw new WebFetchError("timeout", `Request to ${hostOf(target)} timed out after ${Math.round(timeoutMs / 1000)} s`, undefined, target);
    if (opts.signal?.aborted) throw new WebFetchError("aborted", "Request cancelled", undefined, target);
    const raw = (e as Error)?.message ?? String(e);
    const msg = /closed unexpectedly|ECONNRESET|reset by peer/i.test(raw)
      ? "connection reset during TLS handshake (this network or a firewall appears to block the host; it is not a code problem)"
      : /ENOTFOUND|getaddrinfo|resolve/i.test(raw)
        ? "DNS lookup failed (host name does not resolve)"
        : raw.replace(/\s*For more information, pass `verbose: true`.*$/, "");
    throw new WebFetchError("network", `Could not reach ${hostOf(target)}: ${msg}`, undefined, target);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/** GET (or other) and return the body text; throws WebFetchError("http") on non-2xx. */
export async function fetchText(url: string, opts: WebFetchOptions = {}): Promise<string> {
  const res = await webFetch(url, opts);
  if (!res.ok) throw new WebFetchError("http", `${hostOf(res.url)} answered HTTP ${res.status}${statusHint(res.status)}`, res.status, res.url);
  return res.text;
}

/** GET (or other) and parse JSON; throws WebFetchError for non-2xx or unparsable bodies. */
export async function fetchJson<T = unknown>(url: string, opts: WebFetchOptions = {}): Promise<T> {
  const res = await webFetch(url, { ...opts, headers: { accept: "application/json", ...(opts.headers ?? {}) } });
  if (!res.ok) throw new WebFetchError("http", `${hostOf(res.url)} answered HTTP ${res.status}${statusHint(res.status)}`, res.status, res.url);
  try {
    return JSON.parse(res.text) as T;
  } catch {
    throw new WebFetchError("http", `${hostOf(res.url)} returned a non-JSON body (${res.contentType || "unknown content-type"})`, res.status, res.url);
  }
}

function statusHint(status: number): string {
  if (status === 401 || status === 403) return " (access denied — the site may block automated clients)";
  if (status === 404) return " (not found)";
  if (status === 429) return " (rate limited — try again in a minute)";
  if (status >= 500) return " (server error)";
  return "";
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function lowerKeys(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (typeof v === "string") out[k.toLowerCase()] = v;
  return out;
}

// ---------------------------------------------------------------------------
// HTML → text
// ---------------------------------------------------------------------------
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  laquo: "«",
  raquo: "»",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  middot: "·",
  deg: "°",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  times: "×",
  divide: "÷",
  plusmn: "±",
  frac12: "½",
  frac14: "¼",
  frac34: "¾",
  eacute: "é",
  egrave: "è",
  agrave: "à",
  aacute: "á",
  ccedil: "ç",
  ntilde: "ñ",
  ouml: "ö",
  uuml: "ü",
  auml: "ä",
  szlig: "ß",
};

/** Decode numeric and common named HTML entities. */
export function decodeEntities(s: string): string {
  if (!s || s.indexOf("&") === -1) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]{1,8});/gi, (m, ent: string) => {
    if (ent[0] === "#") {
      const code = ent[1]?.toLowerCase() === "x" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return m;
      try {
        return String.fromCodePoint(code);
      } catch {
        return m;
      }
    }
    const v = NAMED_ENTITIES[ent] ?? NAMED_ENTITIES[ent.toLowerCase()];
    return v ?? m;
  });
}

const BLOCK_TAGS = "p|div|section|article|header|footer|main|aside|nav|ul|ol|table|thead|tbody|tfoot|tr|blockquote|pre|form|fieldset|figure|figcaption|address|details|summary|dl|dt|dd|hr|h[1-6]";

export interface HtmlToTextOptions {
  /** Max chars of the result (default 40k). Clipped with a marker. */
  maxChars?: number;
  /** Keep link targets as "text (url)". Default false. */
  links?: boolean;
  /** Prefer <main>/<article> content when present. Default true. */
  mainContent?: boolean;
}

/**
 * Convert HTML to readable plain text. Pure string processing (no DOM):
 *  - drops <script>, <style>, <noscript>, <template>, <svg>, <head>, comments
 *  - prefers <main>/<article> when `mainContent` is on and the block is substantial
 *  - headings become "# Heading", list items "- item", <br> and block tags → newlines
 *  - collapses whitespace, max two consecutive blank lines, decodes entities
 */
export function htmlToText(html: string, opts: HtmlToTextOptions = {}): string {
  if (typeof html !== "string" || !html) return "";
  const maxChars = opts.maxChars ?? DEFAULT_TEXT_CAP;
  let s = html;

  // Remove non-content containers wholesale.
  s = s.replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(/<(script|style|noscript|template|svg|canvas|iframe|object|embed|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");

  if (opts.mainContent !== false) {
    const main = /<(main|article)\b[^>]*>([\s\S]*?)<\/\1\s*>/i.exec(s);
    if (main && main[2] && main[2].replace(/<[^>]+>/g, "").trim().length > 400) s = main[2];
  }

  // Line breaks and structure.
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<h([1-6])\b[^>]*>/gi, (_m, lvl: string) => `\n\n${"#".repeat(Number(lvl))} `);
  s = s.replace(/<\/h[1-6]\s*>/gi, "\n\n");
  s = s.replace(/<li\b[^>]*>/gi, "\n- ");
  s = s.replace(/<\/li\s*>/gi, "");
  s = s.replace(/<(?:td|th)\b[^>]*>/gi, " | ");
  s = s.replace(/<\/(?:td|th)\s*>/gi, "");
  s = s.replace(/<\/tr\s*>/gi, "\n");
  if (opts.links) {
    s = s.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_m, href: string, inner: string) => {
      const text = inner.replace(/<[^>]+>/g, "").trim();
      if (!text || href.startsWith("#") || href.startsWith("javascript:")) return inner;
      return `${text} (${href})`;
    });
  }
  s = s.replace(new RegExp(`<\\/?(?:${BLOCK_TAGS})\\b[^>]*>`, "gi"), "\n");
  // Everything else: strip tags.
  s = s.replace(/<[^>]+>/g, " ");
  s = decodeEntities(s);
  // Whitespace normalisation.
  s = s.replace(/ /g, " ");
  s = s.replace(/[ \t\f\v]+/g, " ");
  s = s.replace(/ *\n */g, "\n");
  s = s.replace(/\n{3,}/g, "\n\n");
  s = s.trim();
  if (s.length > maxChars) s = `${s.slice(0, Math.max(0, maxChars - 24))}\n…[text clipped]`;
  return s;
}

/** Page title from <title> or og:title (decoded, whitespace-collapsed). */
export function extractTitle(html: string): string {
  if (!html) return "";
  const t = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  if (t && t[1] && t[1].trim()) return decodeEntities(t[1]).replace(/\s+/g, " ").trim();
  const og = /<meta\b[^>]*property=["']og:title["'][^>]*content=["']([^"']*)["']/i.exec(html) ?? /<meta\b[^>]*content=["']([^"']*)["'][^>]*property=["']og:title["']/i.exec(html);
  return og && og[1] ? decodeEntities(og[1]).trim() : "";
}

/** Clip text for the model with a visible marker. */
export function clipText(text: string, max: number = DEFAULT_TEXT_CAP): string {
  if (typeof text !== "string") return "";
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 24))}\n…[text clipped]`;
}

// ---------------------------------------------------------------------------
// ToolResult builders
// ---------------------------------------------------------------------------
export function textResult(text: string, summary?: string): ToolResult {
  return { content: [{ type: "text", text }], summary: summary ?? firstLine(text) };
}

export function jsonResult(value: unknown, summary?: string): ToolResult {
  return { content: [{ type: "json", value }], summary: summary ?? "ok" };
}

export function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true, summary: firstLine(message) };
}

/** Turn any thrown value into a helpful isError ToolResult. */
export function errorFrom(e: unknown, context?: string): ToolResult {
  const prefix = context ? `${context}: ` : "";
  if (e instanceof WebFetchError) return errorResult(`${prefix}${e.message}`);
  const msg = e instanceof Error ? e.message : String(e);
  return errorResult(`${prefix}${msg}`);
}

function firstLine(s: string): string {
  const line = (s ?? "").split("\n").find((l) => l.trim()) ?? "";
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}

/** Compact number formatting for model-facing text (1234567 → "1.23M"). */
export function fmtNum(n: unknown, digits = 2): string {
  const v = typeof n === "string" ? Number(n) : (n as number);
  if (typeof v !== "number" || !Number.isFinite(v)) return "n/a";
  const abs = Math.abs(v);
  if (abs >= 1e12) return `${(v / 1e12).toFixed(digits)}T`;
  if (abs >= 1e9) return `${(v / 1e9).toFixed(digits)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(digits)}M`;
  if (abs >= 1e4) return `${(v / 1e3).toFixed(1)}K`;
  if (abs >= 100) return v.toFixed(Math.min(digits, 2));
  if (abs >= 1) return v.toFixed(digits);
  return v.toPrecision(3);
}
