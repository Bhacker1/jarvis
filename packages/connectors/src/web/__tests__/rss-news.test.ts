import { describe, expect, test } from "bun:test";
import type { Feed, FeedItem } from "../../_util/web-rss";
import { mergeHeadlines, NEWS_PRESETS } from "../news";
import { appendSeen, pollFeeds, type FeedSubscription } from "../rss";

const item = (id: string, title: string, ms: number, link = `https://f.test/${id}`): FeedItem => ({ id, title, link, summary: `${title} summary`, published: new Date(ms).toISOString(), publishedMs: ms });

const feedOf = (title: string, items: FeedItem[]): Feed => ({ kind: "rss", title, link: "https://f.test", description: "", items });

describe("appendSeen", () => {
  test("dedupes and caps to most recent", () => {
    expect(appendSeen(["a", "b"], ["b", "c"])).toEqual(["a", "b", "c"]);
    const capped = appendSeen(["a", "b", "c"], ["d", "e"], 3);
    expect(capped).toEqual(["c", "d", "e"]);
  });
});

describe("pollFeeds", () => {
  const sub: FeedSubscription = { url: "https://f.test/rss", name: "Feed", addedAt: 0, lastPolledAt: 1 };

  test("emits rss.new only for unseen items of already-polled feeds", async () => {
    const feed = feedOf("Feed", [item("2", "Second", 2000), item("1", "First", 1000)]);
    const seen = ["https://f.test/rss::1"];
    const r = await pollFeeds([sub], seen, async () => feed, 5000);
    expect(r.events).toHaveLength(1);
    expect(r.events[0]!.type).toBe("rss.new");
    expect(r.events[0]!.title).toBe("Feed: Second");
    expect(r.events[0]!.fingerprint).toBe("rss.new:https://f.test/rss::2");
    expect(r.events[0]!.data?.link).toBe("https://f.test/2");
    expect(r.seen).toEqual(["https://f.test/rss::1", "https://f.test/rss::2"]);
    expect(r.feeds[0]!.lastPolledAt).toBe(5000);
    expect(r.feeds[0]!.lastError).toBeUndefined();
  });

  test("first poll of a new subscription seeds without announcing", async () => {
    const fresh: FeedSubscription = { url: "https://f.test/rss", addedAt: 0 };
    const feed = feedOf("Named by feed", [item("1", "First", 1000)]);
    const r = await pollFeeds([fresh], [], async () => feed);
    expect(r.events).toHaveLength(0);
    expect(r.seen).toEqual(["https://f.test/rss::1"]);
    expect(r.feeds[0]!.name).toBe("Named by feed");
    expect(r.feeds[0]!.lastPolledAt).toBeDefined();
  });

  test("records fetch errors without dropping the subscription or seen list", async () => {
    const r = await pollFeeds([sub], ["x"], async () => {
      throw new Error("HTTP 500");
    });
    expect(r.events).toHaveLength(0);
    expect(r.feeds[0]!.lastError).toBe("HTTP 500");
    expect(r.seen).toEqual(["x"]);
  });

  test("caps a burst to 10 announcements but marks everything seen", async () => {
    const items = Array.from({ length: 25 }, (_, i) => item(String(i), `Item ${i}`, 1000 + i));
    const r = await pollFeeds([sub], [], async () => feedOf("Burst", items));
    expect(r.events).toHaveLength(10);
    expect(r.seen).toHaveLength(25);
  });
});

describe("mergeHeadlines", () => {
  test("dedupes by link and title, sorts newest first, applies limit and age filter", () => {
    const now = Date.now();
    const groups = [
      { source: "A", items: [item("a1", "Big Story", now - 1000, "https://a.test/big?utm=1"), item("a2", "Old one", now - 48 * 3_600_000)] },
      { source: "B", items: [item("b1", "Big story", now - 500, "https://b.test/big"), item("b2", "Fresh", now - 100, "https://a.test/big/")] },
      { source: "C", items: [item("c1", "Newest", now)] },
    ];
    const merged = mergeHeadlines(groups, 10);
    expect(merged.map((h) => h.title)).toEqual(["Newest", "Big Story", "Old one"]);
    expect(merged[1]!.source).toBe("A");
    const recent = mergeHeadlines(groups, 10, 24);
    expect(recent.map((h) => h.title)).toEqual(["Newest", "Big Story"]);
    expect(mergeHeadlines(groups, 1)).toHaveLength(1);
  });
  test("presets are well-formed", () => {
    for (const [k, p] of Object.entries(NEWS_PRESETS)) {
      expect(k).toMatch(/^[a-z]+$/);
      expect(p.feeds.length).toBeGreaterThan(1);
      for (const f of p.feeds) expect(f).toMatch(/^https?:\/\//);
    }
  });
});
