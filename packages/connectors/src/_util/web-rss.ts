// Feed parsing shared by the rss, news and (any) podcast connectors.
//
// parseFeed(xml) — RSS 2.0, RSS 1.0/RDF and Atom → a normalised Feed with items
// sorted newest first. Pure (fast-xml-parser only), no network. Tolerates the
// usual real-world mess: CDATA, namespaced tags (dc:date, content:encoded,
// media:*), missing guids, single-item feeds that parse as an object.
import { XMLParser } from "fast-xml-parser";
import { decodeEntities, htmlToText } from "./web-fetch";

export interface FeedItem {
  /** Stable identifier: guid / id / link / hash of title+date. */
  id: string;
  title: string;
  link: string;
  /** Plain-text summary (HTML stripped), clipped. */
  summary: string;
  /** ISO 8601 when parseable, else the raw string, else "". */
  published: string;
  /** Epoch ms or null. */
  publishedMs: number | null;
  author?: string;
  categories?: string[];
  /** Enclosure (podcast audio, media). */
  enclosure?: { url: string; type?: string; length?: number };
}

export interface Feed {
  kind: "rss" | "atom" | "rdf";
  title: string;
  link: string;
  description: string;
  items: FeedItem[];
}

export class FeedParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FeedParseError";
  }
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  cdataPropName: false,
  trimValues: true,
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: true,
  htmlEntities: true,
  removeNSPrefix: false,
});

type AnyRec = Record<string, unknown>;

function asArray<T>(v: T | T[] | undefined | null): T[] {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

/** Text content of a node that may be a string, {#text}, or an array of those. */
function text(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map(text).filter(Boolean).join(" ").trim();
  if (typeof v === "object") {
    const o = v as AnyRec;
    if (typeof o["#text"] === "string") return (o["#text"] as string).trim();
    if (typeof o["#text"] === "number") return String(o["#text"]);
    // Atom <content type="xhtml"><div>…</div></content> — flatten children.
    const parts: string[] = [];
    for (const [k, val] of Object.entries(o)) {
      if (k.startsWith("@_")) continue;
      const t = text(val);
      if (t) parts.push(t);
    }
    return parts.join(" ").trim();
  }
  return "";
}

function attr(v: unknown, name: string): string {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const a = (v as AnyRec)[`@_${name}`];
    if (typeof a === "string") return a.trim();
  }
  return "";
}

function pick(o: AnyRec, ...keys: string[]): unknown {
  for (const k of keys) {
    if (o[k] != null && o[k] !== "") return o[k];
  }
  return undefined;
}

function toIso(raw: string): { iso: string; ms: number | null } {
  if (!raw) return { iso: "", ms: null };
  const ms = Date.parse(raw);
  if (Number.isFinite(ms)) return { iso: new Date(ms).toISOString(), ms };
  // RFC 822 with odd zone names like "PDT"/"EST" sometimes fail in Date.parse — strip and retry.
  const cleaned = raw.replace(/\s+[A-Z]{3,4}$/, "");
  const ms2 = Date.parse(cleaned);
  if (Number.isFinite(ms2)) return { iso: new Date(ms2).toISOString(), ms: ms2 };
  return { iso: raw, ms: null };
}

function cheapHash(s: string): string {
  // FNV-1a 32-bit, hex. Only for id fallbacks (not security).
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function summarise(html: string, max = 600): string {
  const t = htmlToText(decodeEntities(html), { maxChars: max * 2, mainContent: false }).replace(/\s*\n\s*/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Atom <link> handling: prefer rel="alternate" (or no rel), fall back to the first href. */
function atomLink(links: unknown, wantRel: string = "alternate"): string {
  const arr: unknown[] = asArray(links as unknown | unknown[]);
  for (const l of arr) {
    const rel = attr(l, "rel") || "alternate";
    if (rel === wantRel && attr(l, "href")) return attr(l, "href");
  }
  for (const l of arr) {
    if (typeof l === "string" && l.trim()) return l.trim();
    if (attr(l, "href")) return attr(l, "href");
  }
  return "";
}

function parseRssItem(it: AnyRec): FeedItem {
  const title = text(pick(it, "title")) || "(untitled)";
  const linkRaw = pick(it, "link");
  let link = text(linkRaw);
  if (!link) link = attr(linkRaw, "href");
  const guidNode = pick(it, "guid");
  const guid = text(guidNode);
  const dateRaw = text(pick(it, "pubDate", "dc:date", "published", "updated", "lastBuildDate"));
  const { iso, ms } = toIso(dateRaw);
  const body = text(pick(it, "content:encoded", "description", "summary", "media:description"));
  const author = text(pick(it, "dc:creator", "author", "itunes:author"));
  const cats = asArray(it.category as unknown).map(text).filter(Boolean);
  const enc = pick(it, "enclosure", "media:content");
  const encFirst = asArray(enc as AnyRec | AnyRec[])[0];
  const encUrl = attr(encFirst, "url");
  const lenRaw = attr(encFirst, "length") || attr(encFirst, "fileSize");
  return {
    id: guid || link || cheapHash(`${title}|${dateRaw}`),
    title: decodeEntities(title),
    link,
    summary: summarise(body),
    published: iso,
    publishedMs: ms,
    author: author || undefined,
    categories: cats.length ? cats : undefined,
    enclosure: encUrl ? { url: encUrl, type: attr(encFirst, "type") || undefined, length: lenRaw ? Number(lenRaw) || undefined : undefined } : undefined,
  };
}

function parseAtomEntry(en: AnyRec): FeedItem {
  const title = text(pick(en, "title")) || "(untitled)";
  const link = atomLink(en.link);
  const id = text(pick(en, "id"));
  const dateRaw = text(pick(en, "published", "updated", "dc:date", "issued"));
  const { iso, ms } = toIso(dateRaw);
  const body = text(pick(en, "content", "summary"));
  const authorNode = pick(en, "author");
  const author = authorNode && typeof authorNode === "object" ? text((asArray(authorNode as AnyRec | AnyRec[])[0] as AnyRec)?.name) : text(authorNode);
  const cats = asArray(en.category as unknown)
    .map((c) => attr(c, "term") || attr(c, "label") || text(c))
    .filter(Boolean);
  const encHref = atomLink(en.link, "enclosure");
  return {
    id: id || link || cheapHash(`${title}|${dateRaw}`),
    title: decodeEntities(title),
    link,
    summary: summarise(body),
    published: iso,
    publishedMs: ms,
    author: author || undefined,
    categories: cats.length ? cats : undefined,
    enclosure: encHref ? { url: encHref } : undefined,
  };
}

/**
 * Parse RSS 2.0 / RSS 1.0 (RDF) / Atom. Throws FeedParseError when the document
 * is not a recognisable feed (e.g. an HTML page was returned instead).
 */
export function parseFeed(xml: string): Feed {
  if (typeof xml !== "string" || !xml.trim()) throw new FeedParseError("Empty document");
  const trimmed = xml.replace(/^﻿/, "").trimStart();
  if (/^<!doctype html|^<html/i.test(trimmed)) throw new FeedParseError("The URL returned an HTML page, not a feed — look for a link rel=\"alternate\" type=\"application/rss+xml\" on that page.");
  let doc: AnyRec;
  try {
    doc = parser.parse(trimmed) as AnyRec;
  } catch (e) {
    throw new FeedParseError(`Invalid XML: ${(e as Error).message}`);
  }
  if (!doc || typeof doc !== "object") throw new FeedParseError("Invalid XML document");

  // RSS 2.0
  const rss = doc.rss as AnyRec | undefined;
  if (rss && typeof rss === "object") {
    const ch = (asArray(rss.channel as AnyRec | AnyRec[])[0] ?? {}) as AnyRec;
    const items = asArray(ch.item as AnyRec | AnyRec[]).map(parseRssItem);
    return finish({
      kind: "rss",
      title: decodeEntities(text(ch.title)),
      link: text(ch.link) || attr(ch.link, "href"),
      description: summarise(text(ch.description), 400),
      items,
    });
  }
  // Atom
  const feed = doc.feed as AnyRec | undefined;
  if (feed && typeof feed === "object") {
    const items = asArray(feed.entry as AnyRec | AnyRec[]).map(parseAtomEntry);
    return finish({
      kind: "atom",
      title: decodeEntities(text(feed.title)),
      link: atomLink(feed.link),
      description: summarise(text(pick(feed, "subtitle", "tagline")), 400),
      items,
    });
  }
  // RSS 1.0 / RDF
  const rdf = (doc["rdf:RDF"] ?? doc.RDF) as AnyRec | undefined;
  if (rdf && typeof rdf === "object") {
    const ch = (asArray(rdf.channel as AnyRec | AnyRec[])[0] ?? {}) as AnyRec;
    const items = asArray(rdf.item as AnyRec | AnyRec[]).map(parseRssItem);
    return finish({
      kind: "rdf",
      title: decodeEntities(text(ch.title)),
      link: text(ch.link),
      description: summarise(text(ch.description), 400),
      items,
    });
  }
  const rootKeys = Object.keys(doc).filter((k) => !k.startsWith("?"));
  throw new FeedParseError(`Not an RSS/Atom feed (root element: ${rootKeys[0] ?? "none"})`);
}

function finish(f: Feed): Feed {
  f.items.sort((a, b) => (b.publishedMs ?? -1) - (a.publishedMs ?? -1));
  return f;
}

/** Compact one-line-per-item rendering for the model. */
export function formatFeedItems(items: FeedItem[], opts: { withSummary?: boolean; maxSummary?: number } = {}): string {
  if (!items.length) return "(no items)";
  const withSummary = opts.withSummary !== false;
  const maxSummary = opts.maxSummary ?? 220;
  return items
    .map((it, i) => {
      const when = it.published ? ` — ${it.published.slice(0, 16).replace("T", " ")}` : "";
      const head = `${i + 1}. ${it.title}${when}${it.link ? `\n   ${it.link}` : ""}`;
      if (!withSummary || !it.summary) return head;
      const s = it.summary.length > maxSummary ? `${it.summary.slice(0, maxSummary - 1)}…` : it.summary;
      return `${head}\n   ${s}`;
    })
    .join("\n");
}
