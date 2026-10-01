// web_search connector.
//   search_web [read] — when the active provider is Anthropic the agent loop
//   attaches the native `web_search` server tool, so we tell the model to use
//   it. Otherwise we scrape DuckDuckGo's HTML endpoint (then the Lite endpoint
//   as a fallback) and return the top results.
import { z } from "zod/v4";
import type { Connector, ConnectorContext, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { decodeEntities, errorResult, textResult, webFetch, WebFetchError } from "../_util/web-fetch";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

const MAX_RESULTS = 8;
/** DDG's endpoints refuse obviously non-browser agents on the retry path. */
const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36";

const inputSchema = z.object({
  query: z.string().min(1).max(400).describe("Search query. Use plain keywords; quote exact phrases."),
  limit: z.number().int().min(1).max(MAX_RESULTS).default(MAX_RESULTS).describe("Max results to return (1–8, default 8)."),
  region: z.string().optional().describe("Optional DuckDuckGo region code such as 'us-en' or 'uk-en'."),
});
type Input = z.infer<typeof inputSchema>;

/** Unwrap DDG redirect links (//duckduckgo.com/l/?uddg=<encoded>&rut=…) to the real URL. */
export function unwrapDdgUrl(href: string): string {
  let h = decodeEntities(href.trim());
  if (h.startsWith("//")) h = `https:${h}`;
  try {
    const u = new URL(h, "https://duckduckgo.com");
    if (/duckduckgo\.com$/i.test(u.hostname) && u.pathname.startsWith("/l/")) {
      const real = u.searchParams.get("uddg");
      if (real) return real;
    }
    return u.toString();
  } catch {
    return h;
  }
}

function clean(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

/** Parse https://html.duckduckgo.com/html/ output. Pure. */
export function parseDdgHtml(html: string, limit = MAX_RESULTS): SearchResult[] {
  const out: SearchResult[] = [];
  if (!html) return out;
  const blocks = html.split(/<div\b[^>]*class="[^"]*\bresult\b[^"]*"/i).slice(1);
  for (const b of blocks) {
    const a = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(b) ?? /<a\b[^>]*href="([^"]+)"[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(b);
    if (!a) continue;
    const url = unwrapDdgUrl(a[1]!);
    const title = clean(a[2]!);
    const sn = /<(?:a|div)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/i.exec(b);
    const snippet = sn ? clean(sn[1]!) : "";
    if (!url || !title) continue;
    if (/duckduckgo\.com\/y\.js|ad_domain=/.test(a[1]!)) continue; // sponsored
    out.push({ title, url, snippet });
    if (out.length >= limit) break;
  }
  return out;
}

/** Parse https://lite.duckduckgo.com/lite/ output. Pure. */
export function parseDdgLite(html: string, limit = MAX_RESULTS): SearchResult[] {
  const out: SearchResult[] = [];
  if (!html) return out;
  const linkRe = /<a\b[^>]*class=['"]result-link['"][^>]*href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>|<a\b[^>]*href=['"]([^'"]+)['"][^>]*class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>/gi;
  const snippets: string[] = [];
  const snipRe = /<td\b[^>]*class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/gi;
  let sm: RegExpExecArray | null;
  while ((sm = snipRe.exec(html))) snippets.push(clean(sm[1]!));
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = linkRe.exec(html))) {
    const href = m[1] ?? m[3] ?? "";
    const title = clean(m[2] ?? m[4] ?? "");
    const url = unwrapDdgUrl(href);
    if (!url || !title || /duckduckgo\.com\/y\.js/.test(href)) {
      i++;
      continue;
    }
    out.push({ title, url, snippet: snippets[i] ?? "" });
    i++;
    if (out.length >= limit) break;
  }
  return out;
}

function looksBlocked(html: string): boolean {
  return /anomaly-modal|bots use DuckDuckGo too|please complete the following challenge|captcha/i.test(html);
}

export function formatResults(query: string, results: SearchResult[]): string {
  if (!results.length) return `No results for "${query}".`;
  return [`Top ${results.length} results for "${query}":`, ...results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`)].join("\n");
}

async function ddgHtml(query: string, limit: number, region: string | undefined, signal?: AbortSignal, ua?: string): Promise<SearchResult[]> {
  const params = new URLSearchParams({ q: query });
  if (region) params.set("kl", region);
  const res = await webFetch(`https://html.duckduckgo.com/html/?${params}`, { signal, userAgent: ua, headers: { accept: "text/html" } });
  if (!res.ok) throw new WebFetchError("http", `DuckDuckGo HTML endpoint answered HTTP ${res.status}`, res.status, res.url);
  if (looksBlocked(res.text)) throw new WebFetchError("http", "DuckDuckGo presented a bot challenge", res.status, res.url);
  return parseDdgHtml(res.text, limit);
}

async function ddgLite(query: string, limit: number, region: string | undefined, signal?: AbortSignal, ua?: string): Promise<SearchResult[]> {
  const params = new URLSearchParams({ q: query });
  if (region) params.set("kl", region);
  const res = await webFetch(`https://lite.duckduckgo.com/lite/?${params}`, { signal, userAgent: ua, headers: { accept: "text/html" } });
  if (!res.ok) throw new WebFetchError("http", `DuckDuckGo Lite endpoint answered HTTP ${res.status}`, res.status, res.url);
  if (looksBlocked(res.text)) throw new WebFetchError("http", "DuckDuckGo Lite presented a bot challenge", res.status, res.url);
  return parseDdgLite(res.text, limit);
}

/** Try HTML → Lite, first with our UA then with a browser UA. Returns results or throws the last error. */
export async function duckDuckGoSearch(query: string, limit: number, region?: string, signal?: AbortSignal): Promise<{ results: SearchResult[]; via: string }> {
  const attempts: { label: string; fn: () => Promise<SearchResult[]> }[] = [
    { label: "html", fn: () => ddgHtml(query, limit, region, signal) },
    { label: "lite", fn: () => ddgLite(query, limit, region, signal) },
    { label: "html (browser UA)", fn: () => ddgHtml(query, limit, region, signal, BROWSER_UA) },
    { label: "lite (browser UA)", fn: () => ddgLite(query, limit, region, signal, BROWSER_UA) },
  ];
  let lastErr: unknown = null;
  for (const a of attempts) {
    try {
      const results = await a.fn();
      if (results.length) return { results, via: a.label };
      lastErr = new Error(`no results parsed from ${a.label}`);
    } catch (e) {
      lastErr = e;
      if (signal?.aborted) break;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function run(ctx: ToolContext, input: Input): Promise<ToolResult> {
  const provider = ctx.getSetting<string>("provider.id", "");
  if (provider === "anthropic") {
    return textResult(
      `Native web search is available in this session: call the built-in web_search server tool directly with the query "${input.query}" instead of this tool. It returns fresher, cited results.`,
      "Use native web_search",
    );
  }
  try {
    const { results, via } = await duckDuckGoSearch(input.query, input.limit, input.region, ctx.signal);
    ctx.log("debug", "web search", { via, n: results.length });
    return textResult(formatResults(input.query, results), `${results.length} results for "${input.query}"`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return errorResult(`Web search failed (${msg}). Try http_get on a specific site's search page, or rephrase the query.`);
  }
}

const searchWeb: Tool<Input> = {
  name: "search_web",
  description:
    "Search the web and return the top results as {title, url, snippet}. Use for anything that needs current information or a source to read next (then open the best link with http_get or browser_open). Returns up to 8 results. When the Anthropic native web_search tool is available it should be preferred and this tool will say so.",
  inputSchema,
  risk: "read",
  run,
};

export const webSearchConnector: Connector = {
  id: "web_search",
  name: "Web search",
  category: "web",
  description: "Web search via Anthropic's native web_search server tool, with a DuckDuckGo fallback when another provider is active.",
  icon: "search",
  requirements: [],
  status(ctx: ConnectorContext) {
    const provider = ctx.getSetting<string>("provider.id", "");
    return { state: "ready" as const, detail: provider === "anthropic" ? "Using Anthropic native web_search; DuckDuckGo fallback on standby." : "Using DuckDuckGo (no key required)." };
  },
  tools(): Tool[] {
    return [searchWeb];
  },
  async selfTest() {
    const t0 = Date.now();
    try {
      const { results, via } = await duckDuckGoSearch("open-meteo api", 3);
      return { ok: true, detail: `DuckDuckGo ${via} returned ${results.length} results`, durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: `DuckDuckGo unreachable or blocked: ${(e as Error).message}`, durationMs: Date.now() - t0 };
    }
  },
  guidance: "Search first, then read: follow up a search_web hit with http_get (static pages) or browser_open (JavaScript-heavy pages). Quote sources by URL when reporting.",
};
