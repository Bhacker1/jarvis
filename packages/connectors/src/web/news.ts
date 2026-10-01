// news connector — headlines from curated RSS presets by topic (tech/business/world/ai/science),
// merged, de-duplicated and sorted newest first. Reuses the rss helper. No key.
import { z } from "zod/v4";
import type { Connector, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { errorResult, hostOf, textResult } from "../_util/web-fetch";
import type { FeedItem } from "../_util/web-rss";
import { loadFeed } from "./rss";

export const NEWS_PRESETS: Record<string, { label: string; feeds: string[] }> = {
  tech: {
    label: "Technology",
    feeds: ["https://www.theverge.com/rss/index.xml", "https://feeds.arstechnica.com/arstechnica/technology-lab", "https://techcrunch.com/feed/", "https://hnrss.org/frontpage?points=100"],
  },
  business: {
    label: "Business & markets",
    feeds: ["https://feeds.bbci.co.uk/news/business/rss.xml", "https://www.cnbc.com/id/100003114/device/rss/rss.html", "https://feeds.marketwatch.com/marketwatch/topstories/"],
  },
  world: {
    label: "World",
    feeds: ["https://feeds.bbci.co.uk/news/world/rss.xml", "https://rss.nytimes.com/services/xml/rss/nyt/World.xml", "https://www.aljazeera.com/xml/rss/all.xml"],
  },
  us: {
    label: "United States",
    feeds: ["https://rss.nytimes.com/services/xml/rss/nyt/US.xml", "https://feeds.npr.org/1003/rss.xml", "https://feeds.bbci.co.uk/news/world/us_and_canada/rss.xml"],
  },
  ai: {
    label: "AI",
    feeds: ["https://www.technologyreview.com/topic/artificial-intelligence/feed", "https://www.theverge.com/rss/ai-artificial-intelligence/index.xml", "https://feeds.arstechnica.com/arstechnica/technology-lab", "http://export.arxiv.org/rss/cs.AI"],
  },
  science: {
    label: "Science",
    feeds: ["https://www.sciencedaily.com/rss/top/science.xml", "https://feeds.bbci.co.uk/news/science_and_environment/rss.xml", "https://www.nasa.gov/news-release/feed/"],
  },
};

export type NewsTopic = keyof typeof NEWS_PRESETS;
const topics = Object.keys(NEWS_PRESETS) as [NewsTopic, ...NewsTopic[]];

export interface Headline extends FeedItem {
  source: string;
}

/** Merge feed results: drop duplicates (same link or same normalised title), newest first. Pure. */
export function mergeHeadlines(groups: { source: string; items: FeedItem[] }[], limit: number, maxAgeHours?: number): Headline[] {
  const seenLink = new Set<string>();
  const seenTitle = new Set<string>();
  const cutoff = maxAgeHours ? Date.now() - maxAgeHours * 3_600_000 : null;
  const all: Headline[] = [];
  for (const g of groups) {
    for (const it of g.items) {
      if (cutoff && it.publishedMs != null && it.publishedMs < cutoff) continue;
      const linkKey = it.link.replace(/[?#].*$/, "").replace(/\/$/, "").toLowerCase();
      const titleKey = it.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      if ((linkKey && seenLink.has(linkKey)) || (titleKey && seenTitle.has(titleKey))) continue;
      if (linkKey) seenLink.add(linkKey);
      if (titleKey) seenTitle.add(titleKey);
      all.push({ ...it, source: g.source });
    }
  }
  all.sort((a, b) => (b.publishedMs ?? -1) - (a.publishedMs ?? -1));
  return all.slice(0, limit);
}

export function formatHeadlines(label: string, items: Headline[]): string {
  if (!items.length) return `No ${label} headlines available right now.`;
  return [
    `${label} headlines (${items.length}):`,
    ...items.map((h, i) => {
      const when = h.published ? h.published.slice(0, 16).replace("T", " ") : "";
      const sum = h.summary ? `\n   ${h.summary.length > 180 ? `${h.summary.slice(0, 179)}…` : h.summary}` : "";
      return `${i + 1}. ${h.title} — ${h.source}${when ? `, ${when}` : ""}\n   ${h.link}${sum}`;
    }),
  ].join("\n");
}

const inputSchema = z.object({
  topic: z.enum(topics).default("tech").describe(`Topic preset: ${topics.join(", ")}.`),
  limit: z.number().int().min(1).max(40).default(12).describe("Max headlines after merging (default 12)."),
  maxAgeHours: z.number().int().min(1).max(168).optional().describe("Only items newer than this many hours (default: no filter)."),
  keyword: z.string().max(80).optional().describe("Optional keyword filter applied to titles/summaries (case-insensitive)."),
});
type Input = z.infer<typeof inputSchema>;

export async function gatherTopic(topic: NewsTopic, signal?: AbortSignal): Promise<{ groups: { source: string; items: FeedItem[] }[]; errors: string[] }> {
  const preset = NEWS_PRESETS[topic]!;
  const results = await Promise.allSettled(preset.feeds.map((u) => loadFeed(u, signal)));
  const groups: { source: string; items: FeedItem[] }[] = [];
  const errors: string[] = [];
  results.forEach((r, i) => {
    const url = preset.feeds[i]!;
    if (r.status === "fulfilled") groups.push({ source: r.value.title || hostOf(url), items: r.value.items });
    else errors.push(`${hostOf(url)}: ${(r.reason as Error)?.message ?? String(r.reason)}`);
  });
  return { groups, errors };
}

async function run(ctx: ToolContext, input: Input): Promise<ToolResult> {
  const preset = NEWS_PRESETS[input.topic];
  if (!preset) return errorResult(`Unknown topic "${input.topic}". Choose one of: ${topics.join(", ")}.`);
  const { groups, errors } = await gatherTopic(input.topic, ctx.signal);
  if (!groups.length) return errorResult(`All ${preset.label} sources failed:\n${errors.join("\n")}`);
  let items = mergeHeadlines(groups, input.keyword ? 200 : input.limit, input.maxAgeHours);
  if (input.keyword) {
    const k = input.keyword.toLowerCase();
    items = items.filter((h) => h.title.toLowerCase().includes(k) || h.summary.toLowerCase().includes(k)).slice(0, input.limit);
  }
  let text = formatHeadlines(preset.label, items);
  if (errors.length) text += `\n\n(${errors.length} source${errors.length === 1 ? "" : "s"} unavailable: ${errors.map((e) => e.split(":")[0]).join(", ")})`;
  return textResult(text, `${items.length} ${preset.label} headlines`);
}

const getNews: Tool<Input> = {
  name: "get_news",
  description: `Latest headlines for a topic from curated RSS sources (${topics.join("/")}), merged across outlets, de-duplicated and sorted newest first with source, time, link and a one-line summary. Use for briefings and 'what's happening in X'. For a specific outlet use fetch_feed; for arbitrary topics use search_web.`,
  inputSchema,
  risk: "read",
  run,
};

export const newsConnector: Connector = {
  id: "news",
  name: "News",
  category: "web",
  description: "Topic headlines (tech, business, world, US, AI, science) from curated RSS sources — no key.",
  icon: "newspaper",
  requirements: [],
  status() {
    return { state: "ready" as const, detail: `${Object.keys(NEWS_PRESETS).length} topic presets.` };
  },
  tools(): Tool[] {
    return [getNews];
  },
  async selfTest() {
    const t0 = Date.now();
    try {
      const feed = await loadFeed("https://feeds.bbci.co.uk/news/world/rss.xml");
      return { ok: feed.items.length > 0, detail: `BBC World feed: ${feed.items.length} items`, durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
};
