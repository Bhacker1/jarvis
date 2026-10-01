// wikipedia connector — page summaries (REST) and full-text search (Action API). No key.
import { z } from "zod/v4";
import type { Connector, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { decodeEntities, errorFrom, errorResult, fetchJson, textResult, WebFetchError } from "../_util/web-fetch";

const langField = z.string().regex(/^[a-z]{2,3}(-[a-z]+)?$/i).default("en").describe("Wikipedia language edition, e.g. 'en', 'de', 'fr' (default en).");

const summarySchema = z.object({
  title: z.string().min(1).max(300).describe("Article title or a close phrase (e.g. 'Alan Turing', 'Photosynthesis'). Redirects are followed."),
  lang: langField,
});
const searchSchema = z.object({
  query: z.string().min(1).max(300).describe("Search terms."),
  limit: z.number().int().min(1).max(20).default(8).describe("Max results (default 8)."),
  lang: langField,
});

interface Summary {
  type?: string;
  title?: string;
  description?: string;
  extract?: string;
  content_urls?: { desktop?: { page?: string } };
  coordinates?: { lat: number; lon: number };
}

export async function wikiSummary(title: string, lang: string, signal?: AbortSignal): Promise<Summary> {
  const url = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.trim().replace(/\s+/g, "_"))}?redirect=true`;
  return fetchJson<Summary>(url, { signal });
}

interface SearchResponse {
  query?: { search?: { title: string; snippet: string; wordcount?: number; timestamp?: string }[] };
}

export async function wikiSearch(query: string, lang: string, limit: number, signal?: AbortSignal) {
  const params = new URLSearchParams({ action: "query", list: "search", srsearch: query, srlimit: String(limit), format: "json", utf8: "1", origin: "*" });
  const data = await fetchJson<SearchResponse>(`https://${lang}.wikipedia.org/w/api.php?${params}`, { signal });
  return (data.query?.search ?? []).map((r) => ({
    title: r.title,
    snippet: decodeEntities(r.snippet.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim(),
    url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(r.title.replace(/\s+/g, "_"))}`,
    words: r.wordcount,
  }));
}

async function runSummary(ctx: ToolContext, input: z.infer<typeof summarySchema>): Promise<ToolResult> {
  try {
    const s = await wikiSummary(input.title, input.lang.toLowerCase(), ctx.signal);
    if (s.type === "disambiguation") {
      const alts = await wikiSearch(input.title, input.lang.toLowerCase(), 6, ctx.signal).catch(() => []);
      return textResult(`"${s.title}" is a disambiguation page. Candidates:\n${alts.map((a) => `- ${a.title}: ${a.snippet}`).join("\n") || "(none found)"}\nCall wikipedia_summary again with the exact title.`, `Disambiguation: ${s.title}`);
    }
    const url = s.content_urls?.desktop?.page ?? `https://${input.lang}.wikipedia.org/wiki/${encodeURIComponent(input.title)}`;
    const text = [`${s.title ?? input.title}${s.description ? ` — ${s.description}` : ""}`, s.extract ?? "(no extract)", s.coordinates ? `Coordinates: ${s.coordinates.lat}, ${s.coordinates.lon}` : "", url].filter(Boolean).join("\n");
    return textResult(text, `Wikipedia: ${s.title ?? input.title}`);
  } catch (e) {
    if (e instanceof WebFetchError && e.status === 404) {
      const alts = await wikiSearch(input.title, input.lang.toLowerCase(), 5, ctx.signal).catch(() => []);
      if (alts.length) return errorResult(`No article titled "${input.title}". Did you mean:\n${alts.map((a) => `- ${a.title}`).join("\n")}`);
      return errorResult(`No Wikipedia article titled "${input.title}" and no search hits.`);
    }
    return errorFrom(e, "Wikipedia lookup failed");
  }
}

async function runSearch(ctx: ToolContext, input: z.infer<typeof searchSchema>): Promise<ToolResult> {
  try {
    const hits = await wikiSearch(input.query, input.lang.toLowerCase(), input.limit, ctx.signal);
    if (!hits.length) return textResult(`No Wikipedia articles match "${input.query}".`, "0 results");
    return textResult(hits.map((h, i) => `${i + 1}. ${h.title}${h.words ? ` (${h.words} words)` : ""}\n   ${h.snippet}\n   ${h.url}`).join("\n"), `${hits.length} Wikipedia results`);
  } catch (e) {
    return errorFrom(e, "Wikipedia search failed");
  }
}

const summaryTool: Tool<z.infer<typeof summarySchema>> = {
  name: "wikipedia_summary",
  description: "Get the lead summary of a Wikipedia article (title, one-line description, first paragraphs, URL). Best for quick factual background on people, places, concepts, companies. Follows redirects; reports disambiguation candidates.",
  inputSchema: summarySchema,
  risk: "read",
  run: runSummary,
};

const searchTool: Tool<z.infer<typeof searchSchema>> = {
  name: "wikipedia_search",
  description: "Full-text search of Wikipedia; returns matching article titles with snippets and URLs. Use when the exact article title is unknown, then call wikipedia_summary.",
  inputSchema: searchSchema,
  risk: "read",
  run: runSearch,
};

export const wikipediaConnector: Connector = {
  id: "wikipedia",
  name: "Wikipedia",
  category: "web",
  description: "Article summaries and search across Wikipedia language editions (no key).",
  icon: "book-open",
  requirements: [],
  status() {
    return { state: "ready" as const, detail: "No setup needed." };
  },
  tools(): Tool[] {
    return [summaryTool, searchTool];
  },
  async selfTest() {
    const t0 = Date.now();
    try {
      const s = await wikiSummary("Alan Turing", "en");
      return { ok: !!s.extract, detail: s.extract ? `Fetched summary for "${s.title}"` : "Empty summary", durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
};
