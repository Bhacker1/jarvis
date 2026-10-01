// hackernews connector — Firebase API (top/new/best/ask/show stories, story + comments) and Algolia search. No key.
import { z } from "zod/v4";
import type { Connector, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { errorFrom, errorResult, fetchJson, htmlToText, textResult } from "../_util/web-fetch";

const HN_API = "https://hacker-news.firebaseio.com/v0";
const ALGOLIA = "https://hn.algolia.com/api/v1";

export interface HnItem {
  id: number;
  type?: "story" | "comment" | "job" | "poll" | "pollopt";
  by?: string;
  time?: number;
  text?: string;
  title?: string;
  url?: string;
  score?: number;
  descendants?: number;
  kids?: number[];
  parent?: number;
  deleted?: boolean;
  dead?: boolean;
}

export const hnLink = (id: number): string => `https://news.ycombinator.com/item?id=${id}`;

export async function hnItem(id: number, signal?: AbortSignal): Promise<HnItem | null> {
  return fetchJson<HnItem | null>(`${HN_API}/item/${id}.json`, { signal, timeoutMs: 10_000 });
}

/** Fetch items concurrently in small batches (Firebase is fast; keep it polite). */
export async function hnItems(ids: number[], signal?: AbortSignal, concurrency = 8): Promise<HnItem[]> {
  const out: HnItem[] = [];
  for (let i = 0; i < ids.length; i += concurrency) {
    const batch = ids.slice(i, i + concurrency);
    const results = await Promise.allSettled(batch.map((id) => hnItem(id, signal)));
    for (const r of results) if (r.status === "fulfilled" && r.value && !r.value.deleted && !r.value.dead) out.push(r.value);
  }
  return out;
}

const ago = (unixSec?: number): string => {
  if (!unixSec) return "";
  const m = Math.max(0, Math.round((Date.now() / 1000 - unixSec) / 60));
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
};

export function formatStory(s: HnItem, i?: number): string {
  const head = `${i != null ? `${i + 1}. ` : ""}${s.title ?? "(untitled)"} — ${s.score ?? 0} points, ${s.descendants ?? 0} comments, by ${s.by ?? "?"} ${ago(s.time)}`;
  const links = `${s.url ? `   ${s.url}\n` : ""}   ${hnLink(s.id)}`;
  return `${head}\n${links}`;
}

const listSchema = z.object({
  feed: z.enum(["top", "new", "best", "ask", "show", "job"]).default("top").describe("Which HN list: top (front page), new, best, ask, show, job."),
  limit: z.number().int().min(1).max(30).default(10).describe("How many stories (default 10)."),
});
const storySchema = z.object({
  id: z.number().int().positive().describe("HN item id (from the list tool or a news.ycombinator.com/item?id= URL)."),
  comments: z.number().int().min(0).max(30).default(8).describe("How many top-level comments to include (default 8)."),
});
const searchSchema = z.object({
  query: z.string().min(1).max(200).describe("Search terms (title/url/text)."),
  sort: z.enum(["relevance", "date"]).default("relevance").describe("relevance (popularity-weighted) or date (newest first)."),
  limit: z.number().int().min(1).max(30).default(10).describe("Max hits (default 10)."),
});

async function runList(ctx: ToolContext, input: z.infer<typeof listSchema>): Promise<ToolResult> {
  try {
    const ids = await fetchJson<number[]>(`${HN_API}/${input.feed}stories.json`, { signal: ctx.signal });
    const stories = await hnItems(ids.slice(0, input.limit), ctx.signal);
    if (!stories.length) return errorResult("Hacker News returned no stories.");
    return textResult(`Hacker News ${input.feed} stories:\n${stories.map((s, i) => formatStory(s, i)).join("\n")}`, `${stories.length} HN ${input.feed} stories`);
  } catch (e) {
    return errorFrom(e, "Hacker News fetch failed");
  }
}

async function runStory(ctx: ToolContext, input: z.infer<typeof storySchema>): Promise<ToolResult> {
  try {
    const s = await hnItem(input.id, ctx.signal);
    if (!s) return errorResult(`No HN item with id ${input.id}.`);
    const lines = [formatStory(s)];
    if (s.text) lines.push("", htmlToText(s.text, { maxChars: 4000, mainContent: false }));
    if (input.comments > 0 && s.kids?.length) {
      const kids = await hnItems(s.kids.slice(0, input.comments), ctx.signal);
      lines.push("", `Top comments (${kids.length} of ${s.descendants ?? s.kids.length}):`);
      for (const c of kids) {
        const body = htmlToText(c.text ?? "", { maxChars: 900, mainContent: false }).replace(/\n{2,}/g, "\n");
        lines.push(`- ${c.by ?? "?"} (${ago(c.time)}${c.kids?.length ? `, ${c.kids.length} replies` : ""}): ${body}`);
      }
    }
    return textResult(lines.join("\n"), `HN: ${s.title ?? s.id}`);
  } catch (e) {
    return errorFrom(e, "Hacker News fetch failed");
  }
}

interface AlgoliaHit {
  objectID: string;
  title?: string;
  url?: string;
  author?: string;
  points?: number;
  num_comments?: number;
  created_at_i?: number;
  story_title?: string;
  comment_text?: string;
}

async function runSearch(ctx: ToolContext, input: z.infer<typeof searchSchema>): Promise<ToolResult> {
  try {
    const endpoint = input.sort === "date" ? "search_by_date" : "search";
    const params = new URLSearchParams({ query: input.query, tags: "story", hitsPerPage: String(input.limit) });
    const data = await fetchJson<{ hits?: AlgoliaHit[] }>(`${ALGOLIA}/${endpoint}?${params}`, { signal: ctx.signal });
    const hits = data.hits ?? [];
    if (!hits.length) return textResult(`No Hacker News stories match "${input.query}".`, "0 HN results");
    const text = hits
      .map((h, i) => formatStory({ id: Number(h.objectID), title: h.title ?? h.story_title, url: h.url, by: h.author, score: h.points, descendants: h.num_comments, time: h.created_at_i }, i))
      .join("\n");
    return textResult(`Hacker News search "${input.query}" (${input.sort}):\n${text}`, `${hits.length} HN hits`);
  } catch (e) {
    return errorFrom(e, "Hacker News search failed");
  }
}

const listTool: Tool<z.infer<typeof listSchema>> = {
  name: "hn_stories",
  description: "List Hacker News stories (top/new/best/ask/show/job) with points, comment counts, article URL and discussion link. Use for 'what's on HN', tech news pulse, or finding a discussion to read.",
  inputSchema: listSchema,
  risk: "read",
  run: runList,
};
const storyTool: Tool<z.infer<typeof storySchema>> = {
  name: "hn_story",
  description: "Get one Hacker News item by id: title, score, URL, body text and the top-level comments (plain text). Use to summarise a discussion.",
  inputSchema: storySchema,
  risk: "read",
  run: runStory,
};
const searchTool: Tool<z.infer<typeof searchSchema>> = {
  name: "hn_search",
  description: "Search Hacker News stories by keyword (Algolia), sorted by relevance or date. Use to find past discussions about a product, paper, company or incident.",
  inputSchema: searchSchema,
  risk: "read",
  run: runSearch,
};

export const hackernewsConnector: Connector = {
  id: "hackernews",
  name: "Hacker News",
  category: "web",
  description: "Hacker News front page, story threads with comments, and search (no key).",
  icon: "newspaper",
  requirements: [],
  status() {
    return { state: "ready" as const, detail: "No setup needed." };
  },
  tools(): Tool[] {
    return [listTool, storyTool, searchTool];
  },
  async selfTest() {
    const t0 = Date.now();
    try {
      const ids = await fetchJson<number[]>(`${HN_API}/topstories.json`, { timeoutMs: 8000 });
      return { ok: Array.isArray(ids) && ids.length > 0, detail: `topstories returned ${Array.isArray(ids) ? ids.length : 0} ids`, durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
};
