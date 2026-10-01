// rss connector — fetch/parse feeds, manage subscriptions (setting 'rss.feeds'),
// and a Pulse event source that polls every 15 minutes and emits 'rss.new' per
// unseen item (seen ids in setting 'rss.seen', capped at 500).
import { z } from "zod/v4";
import type { Connector, ConnectorContext, EventSource, JarvisEventInput, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { errorFrom, errorResult, fetchText, hostOf, isHttpUrl, normalizeUrl, textResult } from "../_util/web-fetch";
import { type Feed, type FeedItem, formatFeedItems, parseFeed } from "../_util/web-rss";

export const RSS_FEEDS_KEY = "rss.feeds";
export const RSS_SEEN_KEY = "rss.seen";
export const RSS_SEEN_CAP = 500;
export const RSS_POLL_MS = 15 * 60_000;
const MAX_ITEMS = 50;

export interface FeedSubscription {
  url: string;
  name?: string;
  addedAt: number;
  /** Set after the first successful poll; items before it are never announced. */
  lastPolledAt?: number;
  lastError?: string;
}

type SettingsCtx = Pick<ToolContext, "getSetting" | "setSetting">;

export function readFeeds(ctx: SettingsCtx): FeedSubscription[] {
  const raw = ctx.getSetting<unknown>(RSS_FEEDS_KEY, []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((f): f is FeedSubscription => !!f && typeof f === "object" && typeof (f as FeedSubscription).url === "string");
}

export function writeFeeds(ctx: SettingsCtx, feeds: FeedSubscription[]): void {
  ctx.setSetting(RSS_FEEDS_KEY, feeds);
}

export function readSeen(ctx: SettingsCtx): string[] {
  const raw = ctx.getSetting<unknown>(RSS_SEEN_KEY, []);
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
}

/** Append ids and keep only the most recent `cap`. Pure. */
export function appendSeen(seen: string[], ids: string[], cap = RSS_SEEN_CAP): string[] {
  const set = new Set(seen);
  const out = [...seen];
  for (const id of ids) {
    if (set.has(id)) continue;
    set.add(id);
    out.push(id);
  }
  return out.length > cap ? out.slice(out.length - cap) : out;
}

export const seenKey = (feedUrl: string, item: FeedItem): string => `${feedUrl}::${item.id}`;

/** Fetch + parse a feed URL. Throws WebFetchError / FeedParseError. */
export async function loadFeed(url: string, signal?: AbortSignal): Promise<Feed> {
  const xml = await fetchText(url, { signal, headers: { accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*" } });
  return parseFeed(xml);
}

/**
 * One polling pass over all subscriptions. Pure w.r.t. settings I/O: receives
 * current state, returns the new state + events to emit. `fetch` is injectable
 * so tests can run without network.
 */
export async function pollFeeds(
  feeds: FeedSubscription[],
  seen: string[],
  fetchFeed: (url: string) => Promise<Feed>,
  now = Date.now(),
): Promise<{ feeds: FeedSubscription[]; seen: string[]; events: JarvisEventInput[] }> {
  const events: JarvisEventInput[] = [];
  let nextSeen = seen;
  const nextFeeds: FeedSubscription[] = [];
  for (const sub of feeds) {
    const updated: FeedSubscription = { ...sub };
    try {
      const feed = await fetchFeed(sub.url);
      const ids = feed.items.map((it) => seenKey(sub.url, it));
      const seenSet = new Set(nextSeen);
      const fresh = sub.lastPolledAt ? feed.items.filter((it) => !seenSet.has(seenKey(sub.url, it))) : [];
      for (const it of fresh.slice(0, 10)) {
        events.push({
          type: "rss.new",
          title: `${sub.name || feed.title || hostOf(sub.url)}: ${it.title}`,
          source: "rss",
          urgency: "low",
          fingerprint: `rss.new:${seenKey(sub.url, it)}`,
          data: { feed: sub.name || feed.title, feedUrl: sub.url, title: it.title, link: it.link, summary: it.summary.slice(0, 400), published: it.published },
        });
      }
      nextSeen = appendSeen(nextSeen, ids);
      updated.lastPolledAt = now;
      updated.lastError = undefined;
      if (!updated.name && feed.title) updated.name = feed.title;
    } catch (e) {
      updated.lastError = (e as Error).message;
    }
    nextFeeds.push(updated);
  }
  return { feeds: nextFeeds, seen: nextSeen, events };
}

const fetchSchema = z.object({
  url: z.string().min(1).describe("Feed URL (RSS 2.0, RSS 1.0 or Atom)."),
  limit: z.number().int().min(1).max(MAX_ITEMS).default(10).describe("Max items to return, newest first (default 10)."),
  withSummary: z.boolean().default(true).describe("Include a short plain-text summary per item."),
});
const subscribeSchema = z.object({
  url: z.string().min(1).describe("Feed URL to follow. JARVIS will announce new items proactively."),
  name: z.string().max(80).optional().describe("Friendly name (defaults to the feed's own title)."),
});
const unsubscribeSchema = z.object({
  url: z.string().min(1).describe("Feed URL (or its friendly name) to stop following."),
});

const fetchFeedTool: Tool<z.infer<typeof fetchSchema>> = {
  name: "fetch_feed",
  description: "Fetch and parse an RSS/Atom feed and return its newest items (title, date, link, summary). Use for blogs, news sites, release feeds, podcasts, subreddit .rss URLs, YouTube channel feeds.",
  inputSchema: fetchSchema,
  risk: "read",
  async run(ctx, input) {
    const url = normalizeUrl(input.url);
    if (!isHttpUrl(url)) return errorResult(`Not an http(s) URL: ${input.url}`);
    try {
      const feed = await loadFeed(url, ctx.signal);
      const items = feed.items.slice(0, input.limit);
      const head = `${feed.title || hostOf(url)} (${feed.kind.toUpperCase()}, ${feed.items.length} items${feed.link ? `, ${feed.link}` : ""})`;
      return textResult(`${head}\n\n${formatFeedItems(items, { withSummary: input.withSummary })}`, `${items.length} items from ${feed.title || hostOf(url)}`);
    } catch (e) {
      return errorFrom(e, `Could not read feed ${hostOf(url)}`);
    }
  },
};

const subscribeTool: Tool<z.infer<typeof subscribeSchema>> = {
  name: "subscribe_feed",
  description: "Follow an RSS/Atom feed: validates it, stores it in the subscription list and makes new items appear as proactive 'rss.new' events (checked every 15 minutes). Existing items are not announced.",
  inputSchema: subscribeSchema,
  risk: "write",
  async run(ctx, input) {
    const url = normalizeUrl(input.url);
    if (!isHttpUrl(url)) return errorResult(`Not an http(s) URL: ${input.url}`);
    const feeds = readFeeds(ctx);
    if (feeds.some((f) => f.url === url)) return textResult(`Already subscribed to ${url}.`, "Already subscribed");
    let feed: Feed;
    try {
      feed = await loadFeed(url, ctx.signal);
    } catch (e) {
      return errorFrom(e, "Feed could not be validated, not subscribed");
    }
    const sub: FeedSubscription = { url, name: input.name?.trim() || feed.title || undefined, addedAt: Date.now(), lastPolledAt: Date.now() };
    writeFeeds(ctx, [...feeds, sub]);
    ctx.setSetting(RSS_SEEN_KEY, appendSeen(readSeen(ctx), feed.items.map((it) => seenKey(url, it))));
    ctx.log("info", "rss: subscribed", { host: hostOf(url) });
    return textResult(`Subscribed to "${sub.name ?? url}" (${feed.items.length} existing items noted, new ones will be announced).`, `Subscribed ${sub.name ?? hostOf(url)}`);
  },
};

const unsubscribeTool: Tool<z.infer<typeof unsubscribeSchema>> = {
  name: "unsubscribe_feed",
  description: "Stop following an RSS/Atom feed, by URL or by its friendly name.",
  inputSchema: unsubscribeSchema,
  risk: "write",
  async run(ctx, input) {
    const feeds = readFeeds(ctx);
    const needle = input.url.trim().toLowerCase();
    const normalized = normalizeUrl(input.url);
    const idx = feeds.findIndex((f) => f.url === normalized || f.url.toLowerCase() === needle || f.name?.toLowerCase() === needle);
    if (idx === -1) return errorResult(`No subscription matches "${input.url}". Use list_feeds to see what is followed.`);
    const [removed] = feeds.splice(idx, 1);
    writeFeeds(ctx, feeds);
    return textResult(`Unsubscribed from "${removed!.name ?? removed!.url}".`, "Unsubscribed");
  },
};

const listTool: Tool<Record<string, never>> = {
  name: "list_feeds",
  description: "List the RSS/Atom feeds JARVIS follows, with last poll time and any fetch error.",
  inputSchema: z.object({}),
  risk: "read",
  async run(ctx) {
    const feeds = readFeeds(ctx);
    if (!feeds.length) return textResult("No feed subscriptions. Use subscribe_feed to add one.", "0 feeds");
    const lines = feeds.map((f, i) => {
      const polled = f.lastPolledAt ? new Date(f.lastPolledAt).toISOString().slice(0, 16).replace("T", " ") : "never";
      return `${i + 1}. ${f.name ?? hostOf(f.url)} — ${f.url}\n   last checked: ${polled}${f.lastError ? `\n   last error: ${f.lastError}` : ""}`;
    });
    return textResult(lines.join("\n"), `${feeds.length} feeds`);
  },
};

function rssEventSource(ctx: ConnectorContext): EventSource {
  return {
    id: "rss:poll",
    description: "Polls subscribed RSS/Atom feeds every 15 minutes and emits rss.new for unseen items.",
    start(emit) {
      let running = false;
      const tick = async () => {
        if (running) return;
        running = true;
        try {
          const feeds = readFeeds(ctx);
          if (!feeds.length) return;
          const result = await pollFeeds(feeds, readSeen(ctx), (u) => loadFeed(u));
          writeFeeds(ctx, result.feeds);
          ctx.setSetting(RSS_SEEN_KEY, result.seen);
          for (const ev of result.events) emit(ev);
          if (result.events.length) ctx.log("info", "rss: new items", { count: result.events.length });
        } catch (e) {
          ctx.log("warn", "rss: poll failed", { error: (e as Error).message });
        } finally {
          running = false;
        }
      };
      const stop = ctx.setInterval(() => void tick(), RSS_POLL_MS);
      setTimeout(() => void tick(), 15_000); // first pass shortly after boot
      return stop;
    },
  };
}

export const rssConnector: Connector = {
  id: "rss",
  name: "RSS / Atom",
  category: "web",
  description: "Read any RSS/Atom feed and follow feeds so new items reach you proactively.",
  icon: "rss",
  requirements: [],
  status(ctx) {
    const n = readFeeds(ctx).length;
    return { state: "ready" as const, detail: n ? `${n} feed${n === 1 ? "" : "s"} followed.` : "Ready — no feeds followed yet." };
  },
  tools(): Tool[] {
    return [fetchFeedTool, subscribeTool, unsubscribeTool, listTool];
  },
  eventSources(ctx) {
    return [rssEventSource(ctx)];
  },
  async selfTest() {
    const t0 = Date.now();
    try {
      const feed = await loadFeed("https://hnrss.org/frontpage?count=3");
      return { ok: feed.items.length > 0, detail: `Parsed "${feed.title}" with ${feed.items.length} items`, durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
  guidance: "When the user wants to 'keep an eye on' a blog, release page or news source that offers a feed, subscribe_feed is the right primitive (cheap, proactive). For arbitrary pages without a feed use create_watch instead.",
};
