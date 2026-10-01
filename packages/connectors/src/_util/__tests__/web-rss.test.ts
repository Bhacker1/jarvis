import { describe, expect, test } from "bun:test";
import { FeedParseError, formatFeedItems, parseFeed } from "../web-rss";

const RSS2 = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel>
  <title>Example Blog</title>
  <link>https://blog.example.com/</link>
  <description>Just &amp; stuff</description>
  <item>
    <title><![CDATA[Older post]]></title>
    <link>https://blog.example.com/older</link>
    <guid isPermaLink="false">older-guid</guid>
    <pubDate>Mon, 01 Sep 2026 10:00:00 GMT</pubDate>
    <description><![CDATA[<p>Hello <b>world</b> &amp; friends</p>]]></description>
    <dc:creator>Ann</dc:creator>
    <category>misc</category>
    <category>news</category>
    <enclosure url="https://blog.example.com/ep1.mp3" type="audio/mpeg" length="12345"/>
  </item>
  <item>
    <title>Newer post</title>
    <link>https://blog.example.com/newer</link>
    <pubDate>Tue, 02 Sep 2026 10:00:00 GMT</pubDate>
    <content:encoded><![CDATA[<div>Rich <i>content</i></div>]]></content:encoded>
  </item>
</channel>
</rss>`;

const ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom Feed</title>
  <subtitle>An atom feed</subtitle>
  <link href="https://atom.example.com/alt" rel="alternate"/>
  <link href="https://atom.example.com/feed.xml" rel="self"/>
  <entry>
    <title type="html">Entry &lt;one&gt;</title>
    <link rel="alternate" href="https://atom.example.com/e1"/>
    <link rel="enclosure" href="https://atom.example.com/e1.mp3"/>
    <id>urn:uuid:1</id>
    <updated>2026-09-03T12:00:00Z</updated>
    <author><name>Bob</name></author>
    <category term="tech"/>
    <summary>Summary text</summary>
  </entry>
  <entry>
    <title>Entry two</title>
    <link href="https://atom.example.com/e2"/>
    <id>urn:uuid:2</id>
    <published>2026-09-04T12:00:00Z</published>
    <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>XHTML body</p></div></content>
  </entry>
</feed>`;

const RDF = `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel rdf:about="https://rdf.example.com/"><title>RDF Feed</title><link>https://rdf.example.com/</link><description>d</description></channel>
  <item rdf:about="https://rdf.example.com/1"><title>RDF item</title><link>https://rdf.example.com/1</link><dc:date>2026-09-05T00:00:00Z</dc:date><description>desc</description></item>
</rdf:RDF>`;

describe("parseFeed RSS 2.0", () => {
  const feed = parseFeed(RSS2);
  test("channel metadata", () => {
    expect(feed.kind).toBe("rss");
    expect(feed.title).toBe("Example Blog");
    expect(feed.link).toBe("https://blog.example.com/");
    expect(feed.description).toBe("Just & stuff");
  });
  test("items sorted newest first with normalised fields", () => {
    expect(feed.items.map((i) => i.title)).toEqual(["Newer post", "Older post"]);
    const older = feed.items[1]!;
    expect(older.id).toBe("older-guid");
    expect(older.link).toBe("https://blog.example.com/older");
    expect(older.published).toBe("2026-09-01T10:00:00.000Z");
    expect(older.summary).toBe("Hello world & friends");
    expect(older.author).toBe("Ann");
    expect(older.categories).toEqual(["misc", "news"]);
    expect(older.enclosure).toEqual({ url: "https://blog.example.com/ep1.mp3", type: "audio/mpeg", length: 12345 });
  });
  test("falls back to link as id and content:encoded as summary", () => {
    const newer = feed.items[0]!;
    expect(newer.id).toBe("https://blog.example.com/newer");
    expect(newer.summary).toBe("Rich content");
  });
});

describe("parseFeed Atom", () => {
  const feed = parseFeed(ATOM);
  test("feed metadata prefers rel=alternate link", () => {
    expect(feed.kind).toBe("atom");
    expect(feed.title).toBe("Atom Feed");
    expect(feed.link).toBe("https://atom.example.com/alt");
    expect(feed.description).toBe("An atom feed");
  });
  test("entries", () => {
    expect(feed.items.map((i) => i.title)).toEqual(["Entry two", "Entry <one>"]);
    const one = feed.items[1]!;
    expect(one.link).toBe("https://atom.example.com/e1");
    expect(one.id).toBe("urn:uuid:1");
    expect(one.author).toBe("Bob");
    expect(one.categories).toEqual(["tech"]);
    expect(one.enclosure?.url).toBe("https://atom.example.com/e1.mp3");
    expect(one.summary).toBe("Summary text");
    const two = feed.items[0]!;
    expect(two.summary).toBe("XHTML body");
    expect(two.published).toBe("2026-09-04T12:00:00.000Z");
  });
});

describe("parseFeed RDF + errors", () => {
  test("RSS 1.0", () => {
    const feed = parseFeed(RDF);
    expect(feed.kind).toBe("rdf");
    expect(feed.title).toBe("RDF Feed");
    expect(feed.items).toHaveLength(1);
    expect(feed.items[0]!.published).toBe("2026-09-05T00:00:00.000Z");
  });
  test("HTML page is rejected with a hint", () => {
    expect(() => parseFeed("<!DOCTYPE html><html><body>nope</body></html>")).toThrow(FeedParseError);
    expect(() => parseFeed("<!DOCTYPE html><html></html>")).toThrow(/rel="alternate"/);
  });
  test("non-feed XML and empty input", () => {
    expect(() => parseFeed("<root><a/></root>")).toThrow(/Not an RSS\/Atom feed \(root element: root\)/);
    expect(() => parseFeed("")).toThrow(FeedParseError);
  });
  test("single item without date gets a stable hashed id and sorts last", () => {
    const feed = parseFeed(`<rss><channel><title>t</title><item><title>no date</title></item></channel></rss>`);
    expect(feed.items[0]!.id).toMatch(/^[0-9a-f]{8}$/);
    expect(feed.items[0]!.publishedMs).toBeNull();
  });
});

describe("formatFeedItems", () => {
  test("renders compact lines", () => {
    const feed = parseFeed(RSS2);
    const out = formatFeedItems(feed.items, { maxSummary: 10 });
    expect(out).toContain("1. Newer post — 2026-09-02 10:00");
    expect(out).toContain("   https://blog.example.com/newer");
    expect(out).toContain("Rich cont…");
    expect(formatFeedItems([])).toBe("(no items)");
  });
});
