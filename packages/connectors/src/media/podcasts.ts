// podcasts connector — iTunes Search API for discovery (no key) and the show's
// own RSS feed for episodes (fast-xml-parser). Read-only.
import { XMLParser } from "fast-xml-parser";
import { z } from "zod/v4";
import type { Connector, Tool } from "@jarvis/core";
import { clampInt, defineTool, errorResult, fetchJson, fetchText, isHttpUrl, jsonResult, timedTest } from "../_util/dev-common";
import { htmlToText } from "../_util/web-fetch";

type Rec = Record<string, unknown>;

export interface PodcastShow {
  id: number | null;
  name: string;
  author: string | null;
  feedUrl: string | null;
  artwork: string | null;
  genres: string[];
  episodeCount: number | null;
  itunesUrl: string | null;
  lastRelease: string | null;
}

export interface PodcastEpisode {
  title: string;
  published: string | null;
  duration: string | null;
  audioUrl: string | null;
  link: string | null;
  description: string | null;
  episodeNumber: number | null;
  season: number | null;
}

/** Shape iTunes Search results (pure). */
export function shapeShows(raw: unknown): PodcastShow[] {
  const results = ((raw as Rec | null)?.results ?? []) as Rec[];
  if (!Array.isArray(results)) return [];
  return results.map((r) => ({
    id: typeof r.collectionId === "number" ? r.collectionId : null,
    name: String(r.collectionName ?? r.trackName ?? ""),
    author: typeof r.artistName === "string" ? r.artistName : null,
    feedUrl: typeof r.feedUrl === "string" ? r.feedUrl : null,
    artwork: typeof r.artworkUrl600 === "string" ? r.artworkUrl600 : typeof r.artworkUrl100 === "string" ? r.artworkUrl100 : null,
    genres: Array.isArray(r.genres) ? (r.genres as unknown[]).map(String).filter((g) => g !== "Podcasts").slice(0, 6) : [],
    episodeCount: typeof r.trackCount === "number" ? r.trackCount : null,
    itunesUrl: typeof r.collectionViewUrl === "string" ? r.collectionViewUrl : null,
    lastRelease: typeof r.releaseDate === "string" ? r.releaseDate.slice(0, 10) : null,
  }));
}

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", textNodeName: "#text", parseTagValue: false, trimValues: true, processEntities: true, htmlEntities: true });

function text(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v.trim() || null;
  if (typeof v === "number") return String(v);
  if (typeof v === "object") {
    const r = v as Rec;
    if (typeof r["#text"] === "string") return r["#text"].trim() || null;
    if (typeof r["@_href"] === "string") return r["@_href"];
  }
  return null;
}

/** Normalise itunes:duration ("3723", "1:02:03", "62:03") → "1:02:03" (pure). */
export function normalizeDuration(v: unknown): string | null {
  const s = text(v);
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const total = Number(s);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const sec = total % 60;
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
  }
  if (/^\d{1,2}(:\d{2}){1,2}$/.test(s)) {
    const parts = s.split(":").map(Number);
    if (parts.length === 2) return `${parts[0]}:${String(parts[1]).padStart(2, "0")}`;
    return s;
  }
  return s;
}

/** Parse an RSS 2.0 podcast feed into show meta + newest-first episodes (pure). */
export function parsePodcastFeed(xml: string, limit = 10): { title: string | null; author: string | null; description: string | null; link: string | null; episodes: PodcastEpisode[]; totalEpisodes: number } {
  let doc: Rec;
  try {
    doc = parser.parse(xml) as Rec;
  } catch (e) {
    throw new Error(`Feed is not valid XML: ${(e as Error).message}`);
  }
  const rss = (doc.rss ?? doc) as Rec;
  const channel = (rss.channel ?? (doc.feed as Rec | undefined)) as Rec | undefined;
  if (!channel) throw new Error("Feed has no <channel> — not an RSS podcast feed.");
  const itemsRaw = channel.item ?? channel.entry ?? [];
  const items = (Array.isArray(itemsRaw) ? itemsRaw : [itemsRaw]) as Rec[];
  const episodes: PodcastEpisode[] = items.map((it) => {
    const enclosure = (Array.isArray(it.enclosure) ? it.enclosure[0] : it.enclosure) as Rec | undefined;
    const desc = text(it["content:encoded"]) ?? text(it.description) ?? text(it["itunes:summary"]) ?? null;
    const pub = text(it.pubDate) ?? text(it.published) ?? text(it.updated);
    const pubDate = pub ? new Date(pub) : null;
    const num = Number(text(it["itunes:episode"]));
    const season = Number(text(it["itunes:season"]));
    return {
      title: text(it.title) ?? "(untitled)",
      published: pubDate && !Number.isNaN(pubDate.getTime()) ? pubDate.toISOString().slice(0, 10) : pub,
      duration: normalizeDuration(it["itunes:duration"]),
      audioUrl: typeof enclosure?.["@_url"] === "string" ? enclosure["@_url"] : null,
      link: text(it.link),
      description: desc ? htmlToText(desc, { maxChars: 600, mainContent: false }) : null,
      episodeNumber: Number.isFinite(num) && num > 0 ? num : null,
      season: Number.isFinite(season) && season > 0 ? season : null,
    };
  });
  episodes.sort((a, b) => (b.published ?? "").localeCompare(a.published ?? ""));
  const owner = channel["itunes:owner"] as Rec | undefined;
  return {
    title: text(channel.title),
    author: text(channel["itunes:author"]) ?? (owner ? text(owner["itunes:name"]) : null),
    description: (() => {
      const d = text(channel["itunes:summary"]) ?? text(channel.description);
      return d ? htmlToText(d, { maxChars: 600, mainContent: false }) : null;
    })(),
    link: text(channel.link),
    episodes: episodes.slice(0, limit),
    totalEpisodes: episodes.length,
  };
}

async function searchShows(term: string, limit: number, signal?: AbortSignal): Promise<PodcastShow[]> {
  const json = await fetchJson(`https://itunes.apple.com/search?media=podcast&entity=podcast&limit=${limit}&term=${encodeURIComponent(term)}`, { signal, timeoutMs: 12_000 });
  return shapeShows(json);
}

function searchTool(): Tool {
  return defineTool({
    name: "podcast_search",
    description: "Find podcasts by name, host or topic (Apple Podcasts directory): show name, author, genres, episode count, artwork and the RSS feed URL to use with podcast_episodes. Read-only.",
    inputSchema: z.object({
      query: z.string().min(1).max(200).describe("Show name, host or topic."),
      limit: z.number().int().min(1).max(25).optional().describe("Max shows (default 8)."),
    }),
    risk: "read",
    async run(ctx, input) {
      const shows = await searchShows(input.query, clampInt(input.limit, 8, 1, 25), ctx.signal);
      return jsonResult({ shows }, `${shows.length} show(s) for "${input.query}"`);
    },
  });
}

function episodesTool(): Tool {
  return defineTool({
    name: "podcast_episodes",
    description: "Latest episodes of a podcast — from its RSS feed URL, or by show name (first search match): title, date, duration, audio URL and a short description. Read-only.",
    inputSchema: z.object({
      show: z.string().min(1).describe("RSS feed URL (https://…/feed.xml) or the show's name."),
      limit: z.number().int().min(1).max(50).optional().describe("Max episodes, newest first (default 10)."),
      search: z.string().optional().describe("Only episodes whose title/description contains this text (case-insensitive)."),
    }),
    risk: "read",
    async run(ctx, input) {
      let feedUrl: string | null = null;
      let showName: string | null = null;
      if (isHttpUrl(input.show.trim())) feedUrl = input.show.trim();
      else {
        const shows = await searchShows(input.show, 3, ctx.signal);
        const hit = shows.find((s) => s.feedUrl);
        if (!hit?.feedUrl) return errorResult(`No podcast found for "${input.show}" with a public feed. Try podcast_search for alternatives.`);
        feedUrl = hit.feedUrl;
        showName = hit.name;
      }
      const xml = await fetchText(feedUrl, { signal: ctx.signal, timeoutMs: 15_000, maxBytes: 8 * 1024 * 1024, headers: { accept: "application/rss+xml, application/xml, text/xml, */*" } });
      const limit = clampInt(input.limit, 10, 1, 50);
      const feed = parsePodcastFeed(xml, input.search ? 500 : limit);
      let episodes = feed.episodes;
      if (input.search) {
        const q = input.search.toLowerCase();
        episodes = episodes.filter((e) => e.title.toLowerCase().includes(q) || (e.description ?? "").toLowerCase().includes(q)).slice(0, limit);
      }
      return jsonResult({ show: feed.title ?? showName, author: feed.author, feedUrl, link: feed.link, totalEpisodes: feed.totalEpisodes, episodes }, `${episodes.length} episode(s) of ${feed.title ?? showName ?? feedUrl}`);
    },
  });
}

export const podcastsConnector: Connector = {
  id: "podcasts",
  name: "Podcasts",
  category: "media",
  description: "Search the podcast directory (iTunes Search API) and read a show's latest episodes from its RSS feed. No key needed.",
  icon: "podcast",
  requirements: [],
  status() {
    return { state: "ready", detail: "public APIs, no key required" };
  },
  tools() {
    return [searchTool(), episodesTool()];
  },
  selfTest() {
    return timedTest(async () => {
      const shows = await searchShows("The Daily", 1);
      return shows.length ? `iTunes search ok (${shows[0]!.name})` : "iTunes search returned no results";
    });
  },
};
