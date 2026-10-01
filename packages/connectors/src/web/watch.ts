// watch connector — web-change and price watchers stored in setting 'watch.items'.
// A Pulse event source polls every 30 minutes, hashes the extracted text (or
// parses a number for price watches) and emits 'watch.changed' with before/after.
//
// Pure helpers (tested without network): extractBySelector, extractNumber,
// hashText, evaluateWatch.
import { createHash } from "node:crypto";
import { z } from "zod/v4";
import type { Connector, ConnectorContext, EventSource, JarvisEventInput, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { decodeEntities, errorFrom, errorResult, hostOf, htmlToText, isHttpUrl, normalizeUrl, textResult, webFetch } from "../_util/web-fetch";

export const WATCH_ITEMS_KEY = "watch.items";
export const WATCH_POLL_MS = 30 * 60_000;
const SNAPSHOT_CAP = 20_000;

export type WatchKind = "web_change" | "price";

export interface WatchItem {
  id: string;
  url: string;
  kind: WatchKind;
  cssSelector?: string;
  /** price: minimum percent move to report (default 0 = any change). web_change: ignored. */
  threshold?: number;
  name?: string;
  createdAt: number;
  lastCheckedAt?: number;
  lastHash?: string;
  lastValue?: number | null;
  /** Clipped snapshot of the extracted text for diffs. */
  lastText?: string;
  lastError?: string;
  changeCount?: number;
}

type SettingsCtx = Pick<ToolContext, "getSetting" | "setSetting">;

export function readWatches(ctx: SettingsCtx): WatchItem[] {
  const raw = ctx.getSetting<unknown>(WATCH_ITEMS_KEY, []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((w): w is WatchItem => !!w && typeof w === "object" && typeof (w as WatchItem).url === "string" && typeof (w as WatchItem).id === "string");
}
export function writeWatches(ctx: SettingsCtx, items: WatchItem[]): void {
  ctx.setSetting(WATCH_ITEMS_KEY, items);
}

export function hashText(text: string): string {
  return createHash("sha256").update(normalizeForHash(text)).digest("hex").slice(0, 24);
}

/** Collapse whitespace and strip obviously volatile tokens (timestamps, "x minutes ago") before hashing. */
export function normalizeForHash(text: string): string {
  return text
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm)?\b/gi, "")
    .replace(/\b\d+\s*(?:seconds?|minutes?|hours?|mins?|hrs?)\s+ago\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extract the first number from text, tolerant of currency symbols and
 * thousands separators: "$1,234.56" → 1234.56, "1.234,56 €" → 1234.56, "12k" → 12000.
 */
export function extractNumber(text: string): number | null {
  if (!text) return null;
  const m = /(?:[$€£¥]\s*)?(-?\d{1,3}(?:[.,\s]\d{3})*(?:[.,]\d+)?|-?\d+(?:[.,]\d+)?)\s*([kKmMbB](?![a-zA-Z]))?/.exec(text);
  if (!m) return null;
  let num = m[1]!.replace(/\s/g, "");
  const lastDot = num.lastIndexOf(".");
  const lastComma = num.lastIndexOf(",");
  if (lastDot !== -1 && lastComma !== -1) {
    // Both present: the later one is the decimal separator.
    num = lastDot > lastComma ? num.replace(/,/g, "") : num.replace(/\./g, "").replace(",", ".");
  } else if (lastComma !== -1) {
    // Only commas: thousands if groups of 3 follow, else decimal.
    const parts = num.split(",");
    num = parts.slice(1).every((p) => p.length === 3) && parts.length > 1 ? parts.join("") : num.replace(",", ".");
  }
  let v = Number(num);
  if (!Number.isFinite(v)) return null;
  const suffix = m[2]?.toLowerCase();
  if (suffix === "k") v *= 1e3;
  else if (suffix === "m") v *= 1e6;
  else if (suffix === "b") v *= 1e9;
  return v;
}

interface SimpleSelector {
  tag?: string;
  id?: string;
  classes: string[];
  attrs: { name: string; value?: string }[];
}

/** Supports a practical subset: tag, #id, .class (several), [attr], [attr=value], combined (div#main.price[data-x=1]). */
export function parseSimpleSelector(selector: string): SimpleSelector | null {
  const s = selector.trim();
  if (!s || /[\s>+~,:]/.test(s)) return null; // no combinators / pseudo-classes
  const out: SimpleSelector = { classes: [], attrs: [] };
  const re = /^([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  let idx = 0;
  let m: RegExpExecArray | null;
  while (idx < s.length) {
    re.lastIndex = idx;
    m = re.exec(s);
    if (!m || m.index !== idx) return null;
    if (m[1]) out.tag = m[1].toLowerCase();
    else if (m[2]) out.id = m[2];
    else if (m[3]) out.classes.push(m[3]);
    else if (m[4]) out.attrs.push({ name: m[4].toLowerCase(), value: m[5] ?? m[6] ?? m[7] });
    idx = re.lastIndex;
  }
  return out;
}

function attrsOf(openTag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  const body = openTag.replace(/^<[a-zA-Z][\w-]*/, "").replace(/\/?>$/, "");
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) attrs[m[1]!.toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  return attrs;
}

const VOID_TAGS = new Set(["br", "hr", "img", "input", "meta", "link", "area", "base", "col", "embed", "source", "track", "wbr", "param"]);

/**
 * Return the outer HTML of the first element matching a simple selector, by
 * scanning tags and depth-counting the matching close tag. Returns null when no
 * element matches; throws for unsupported selectors.
 */
export function extractBySelector(html: string, selector: string): string | null {
  const sel = parseSimpleSelector(selector);
  if (!sel) throw new Error(`Unsupported selector "${selector}": use tag, #id, .class and [attr=value] (no combinators or pseudo-classes).`);
  const tagRe = /<\/?([a-zA-Z][\w-]*)\b[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html))) {
    if (m[0].startsWith("</")) continue;
    const tag = m[1]!.toLowerCase();
    if (sel.tag && tag !== sel.tag) continue;
    const attrs = attrsOf(m[0]);
    if (sel.id && attrs.id !== sel.id) continue;
    if (sel.classes.length) {
      const cls = new Set((attrs.class ?? "").split(/\s+/).filter(Boolean));
      if (!sel.classes.every((c) => cls.has(c))) continue;
    }
    if (!sel.attrs.every((a) => (a.value === undefined ? a.name in attrs : attrs[a.name] === a.value))) continue;
    const start = m.index;
    if (VOID_TAGS.has(tag) || m[0].endsWith("/>")) return m[0];
    // Find the matching close tag.
    const inner = new RegExp(`<\\/?${tag}\\b[^>]*>`, "gi");
    inner.lastIndex = tagRe.lastIndex;
    let depth = 1;
    let im: RegExpExecArray | null;
    while ((im = inner.exec(html))) {
      if (im[0].startsWith("</")) depth--;
      else if (!im[0].endsWith("/>")) depth++;
      if (depth === 0) return html.slice(start, im.index + im[0].length);
    }
    return html.slice(start);
  }
  return null;
}

export interface WatchSnapshot {
  text: string;
  hash: string;
  value: number | null;
}

/** Produce the comparable snapshot for a watch from a page's HTML. Pure. */
export function snapshotFromHtml(html: string, item: Pick<WatchItem, "kind" | "cssSelector">): WatchSnapshot {
  let scope = html;
  if (item.cssSelector) {
    const found = extractBySelector(html, item.cssSelector);
    if (found == null) throw new Error(`Selector "${item.cssSelector}" matched nothing on the page.`);
    scope = found;
  }
  const text = htmlToText(scope, { maxChars: SNAPSHOT_CAP, mainContent: !item.cssSelector });
  const value = item.kind === "price" ? extractNumber(text) : null;
  if (item.kind === "price" && value == null) throw new Error("No number found in the watched text (tighten cssSelector to the price element).");
  return { text, hash: item.kind === "price" ? hashText(String(value)) : hashText(text), value };
}

export interface WatchChange {
  changed: boolean;
  reason?: string;
  before?: { hash?: string; value?: number | null; text?: string };
  after: WatchSnapshot;
  percent?: number | null;
}

/** Decide whether a new snapshot counts as a change for this watch. Pure. */
export function evaluateWatch(item: WatchItem, snap: WatchSnapshot): WatchChange {
  const before = { hash: item.lastHash, value: item.lastValue, text: item.lastText };
  if (item.lastHash === undefined) return { changed: false, reason: "baseline", before, after: snap, percent: null };
  if (item.kind === "price") {
    const prev = item.lastValue;
    const next = snap.value;
    if (prev == null || next == null) return { changed: prev !== next, reason: "value appeared/disappeared", before, after: snap, percent: null };
    if (prev === next) return { changed: false, before, after: snap, percent: 0 };
    const percent = prev === 0 ? null : ((next - prev) / Math.abs(prev)) * 100;
    const threshold = item.threshold ?? 0;
    const changed = percent == null ? true : Math.abs(percent) >= threshold;
    return { changed, reason: changed ? `moved ${percent == null ? "" : `${percent >= 0 ? "+" : ""}${percent.toFixed(2)}%`}` : `below ${threshold}% threshold`, before, after: snap, percent };
  }
  const changed = item.lastHash !== snap.hash;
  return { changed, reason: changed ? "content hash differs" : undefined, before, after: snap, percent: null };
}

/** Short human diff: first differing lines, capped. Pure. */
export function summarizeTextDiff(before: string | undefined, after: string, maxLines = 6): string {
  if (!before) return after.split("\n").slice(0, maxLines).join("\n");
  const a = new Set(before.split("\n").map((l) => l.trim()).filter(Boolean));
  const b = new Set(after.split("\n").map((l) => l.trim()).filter(Boolean));
  const added = [...b].filter((l) => !a.has(l)).slice(0, maxLines);
  const removed = [...a].filter((l) => !b.has(l)).slice(0, maxLines);
  const parts: string[] = [];
  if (added.length) parts.push(`+ ${added.join("\n+ ")}`);
  if (removed.length) parts.push(`- ${removed.join("\n- ")}`);
  return parts.join("\n") || "(whitespace/ordering change)";
}

export async function fetchSnapshot(item: WatchItem, signal?: AbortSignal): Promise<WatchSnapshot> {
  const res = await webFetch(item.url, { signal, headers: { accept: "text/html,application/xhtml+xml,*/*" } });
  if (!res.ok) throw new Error(`${hostOf(item.url)} answered HTTP ${res.status}`);
  return snapshotFromHtml(res.text, item);
}

function describeChange(item: WatchItem, ch: WatchChange): JarvisEventInput {
  const label = item.name ?? hostOf(item.url);
  const data: Record<string, unknown> = { watchId: item.id, url: item.url, kind: item.kind, selector: item.cssSelector };
  let title: string;
  if (item.kind === "price") {
    title = `${label}: ${ch.before?.value ?? "?"} → ${ch.after.value ?? "?"}${ch.percent != null ? ` (${ch.percent >= 0 ? "+" : ""}${ch.percent.toFixed(2)}%)` : ""}`;
    data.before = ch.before?.value;
    data.after = ch.after.value;
    data.percent = ch.percent;
  } else {
    title = `${label} changed`;
    data.diff = summarizeTextDiff(ch.before?.text, ch.after.text);
    data.after = ch.after.text.slice(0, 600);
  }
  return { type: "watch.changed", title, source: "watch", urgency: "normal", fingerprint: `watch.changed:${item.id}:${ch.after.hash}`, data };
}

/** One polling pass. Pure w.r.t. settings; fetch is injectable for tests. */
export async function pollWatches(items: WatchItem[], fetchSnap: (w: WatchItem) => Promise<WatchSnapshot>, now = Date.now()): Promise<{ items: WatchItem[]; events: JarvisEventInput[] }> {
  const events: JarvisEventInput[] = [];
  const out: WatchItem[] = [];
  for (const item of items) {
    const next: WatchItem = { ...item, lastCheckedAt: now };
    try {
      const snap = await fetchSnap(item);
      const ch = evaluateWatch(item, snap);
      if (ch.changed) {
        events.push(describeChange(item, ch));
        next.changeCount = (item.changeCount ?? 0) + 1;
      }
      // Baseline, real changes and web_change snapshots update the stored state. For price watches a
      // sub-threshold wiggle keeps the old reference value, so slow drifts still add up to a report.
      if (item.lastHash === undefined || ch.changed || item.kind !== "price") {
        next.lastHash = snap.hash;
        next.lastValue = snap.value;
        next.lastText = snap.text.slice(0, 4000);
      }
      next.lastError = undefined;
    } catch (e) {
      next.lastError = (e as Error).message;
    }
    out.push(next);
  }
  return { items: out, events };
}

const createSchema = z.object({
  url: z.string().min(1).describe("Page URL to watch."),
  kind: z.enum(["web_change", "price"]).default("web_change").describe("web_change: alert when the (selected) text changes. price: parse the first number in the selected text and alert on moves."),
  cssSelector: z.string().max(200).optional().describe("Narrow to one element: tag, #id, .class, [attr=value] or combinations (e.g. '.price', '#stock-status', 'span[data-testid=price]'). No combinators/pseudo-classes. Strongly recommended for price watches."),
  threshold: z.number().min(0).max(100).optional().describe("price only: minimum percent change to report (default 0 = any change)."),
  name: z.string().max(80).optional().describe("Friendly name used in alerts (defaults to the host)."),
});
const idSchema = z.object({ id: z.string().min(1).describe("Watch id (from list_watches) or its friendly name/URL.") });

function findWatch(items: WatchItem[], key: string): number {
  const k = key.trim().toLowerCase();
  return items.findIndex((w) => w.id === key || w.name?.toLowerCase() === k || w.url.toLowerCase() === k || normalizeUrl(key) === w.url);
}

const createTool: Tool<z.infer<typeof createSchema>> = {
  name: "create_watch",
  description: "Watch a web page (or one element on it) and get a proactive 'watch.changed' alert when its text changes, or — for kind=price — when the number moves by at least `threshold` percent. Checked every 30 minutes. Takes a baseline snapshot now. Use for price drops, stock availability, release pages, job boards, status pages.",
  inputSchema: createSchema,
  risk: "write",
  async run(ctx, input) {
    const url = normalizeUrl(input.url);
    if (!isHttpUrl(url)) return errorResult(`Not an http(s) URL: ${input.url}`);
    if (input.cssSelector && !parseSimpleSelector(input.cssSelector)) return errorResult(`Unsupported selector "${input.cssSelector}". Use tag, #id, .class, [attr=value] or combinations like 'span.price'.`);
    const items = readWatches(ctx);
    const item: WatchItem = {
      id: `w_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      url,
      kind: input.kind,
      cssSelector: input.cssSelector?.trim() || undefined,
      threshold: input.kind === "price" ? input.threshold ?? 0 : undefined,
      name: input.name?.trim() || undefined,
      createdAt: Date.now(),
    };
    try {
      const snap = await fetchSnapshot(item, ctx.signal);
      item.lastHash = snap.hash;
      item.lastValue = snap.value;
      item.lastText = snap.text.slice(0, 4000);
      item.lastCheckedAt = Date.now();
      writeWatches(ctx, [...items, item]);
      ctx.log("info", "watch: created", { id: item.id, host: hostOf(url), kind: item.kind });
      const baseline = item.kind === "price" ? `current value ${snap.value}` : `${snap.text.length} chars of text captured`;
      return textResult(`Watching ${item.name ?? hostOf(url)} (${item.kind}${item.cssSelector ? `, selector ${item.cssSelector}` : ""}${item.threshold ? `, threshold ${item.threshold}%` : ""}). Baseline: ${baseline}. Id: ${item.id}.`, `Watch created: ${item.name ?? hostOf(url)}`);
    } catch (e) {
      return errorFrom(e, "Could not take a baseline snapshot, watch not created");
    }
  },
};

const listTool: Tool<Record<string, never>> = {
  name: "list_watches",
  description: "List active page/price watches with their last check time, last value and any fetch error.",
  inputSchema: z.object({}),
  risk: "read",
  async run(ctx) {
    const items = readWatches(ctx);
    if (!items.length) return textResult("No watches. Use create_watch to add one.", "0 watches");
    const lines = items.map((w, i) => {
      const checked = w.lastCheckedAt ? new Date(w.lastCheckedAt).toISOString().slice(0, 16).replace("T", " ") : "never";
      const val = w.kind === "price" ? ` value=${w.lastValue ?? "?"}${w.threshold ? ` (±${w.threshold}%)` : ""}` : "";
      return `${i + 1}. [${w.id}] ${w.name ?? hostOf(w.url)} — ${w.kind}${w.cssSelector ? ` @ ${w.cssSelector}` : ""}${val}\n   ${w.url}\n   last checked ${checked}, ${w.changeCount ?? 0} change${(w.changeCount ?? 0) === 1 ? "" : "s"}${w.lastError ? `, error: ${w.lastError}` : ""}`;
    });
    return textResult(lines.join("\n"), `${items.length} watches`);
  },
};

const deleteTool: Tool<z.infer<typeof idSchema>> = {
  name: "delete_watch",
  description: "Stop a page/price watch by id, friendly name or URL.",
  inputSchema: idSchema,
  risk: "write",
  async run(ctx, input) {
    const items = readWatches(ctx);
    const idx = findWatch(items, input.id);
    if (idx === -1) return errorResult(`No watch matches "${input.id}". Use list_watches.`);
    const [removed] = items.splice(idx, 1);
    writeWatches(ctx, items);
    return textResult(`Stopped watching ${removed!.name ?? hostOf(removed!.url)}.`, "Watch deleted");
  },
};

const checkTool: Tool<z.infer<typeof idSchema>> = {
  name: "check_watch",
  description: "Check one watch right now (instead of waiting for the 30-minute poll) and report whether it changed since the last snapshot.",
  inputSchema: idSchema,
  risk: "read",
  async run(ctx, input) {
    const items = readWatches(ctx);
    const idx = findWatch(items, input.id);
    if (idx === -1) return errorResult(`No watch matches "${input.id}". Use list_watches.`);
    const item = items[idx]!;
    try {
      const snap = await fetchSnapshot(item, ctx.signal);
      const ch = evaluateWatch(item, snap);
      const updated: WatchItem = { ...item, lastCheckedAt: Date.now(), lastError: undefined };
      if (ch.changed || item.kind !== "price") {
        updated.lastHash = snap.hash;
        updated.lastValue = snap.value;
        updated.lastText = snap.text.slice(0, 4000);
      }
      if (ch.changed) updated.changeCount = (item.changeCount ?? 0) + 1;
      items[idx] = updated;
      writeWatches(ctx, items);
      if (ch.changed) {
        const ev = describeChange(item, ch);
        return textResult(`${ev.title}\n${typeof ev.data?.diff === "string" ? ev.data.diff : ""}`.trim(), ev.title);
      }
      return textResult(item.kind === "price" ? `No reportable change: value ${snap.value} (reference ${item.lastValue}${item.threshold ? `, threshold ${item.threshold}%` : ""}).` : "No change since the last snapshot.", "No change");
    } catch (e) {
      return errorFrom(e, "Watch check failed");
    }
  },
};

function watchEventSource(ctx: ConnectorContext): EventSource {
  return {
    id: "watch:poll",
    description: "Polls page/price watches every 30 minutes and emits watch.changed with before/after.",
    start(emit) {
      let running = false;
      const tick = async () => {
        if (running) return;
        running = true;
        try {
          const items = readWatches(ctx);
          if (!items.length) return;
          const result = await pollWatches(items, (w) => fetchSnapshot(w));
          writeWatches(ctx, result.items);
          for (const ev of result.events) emit(ev);
          if (result.events.length) ctx.log("info", "watch: changes detected", { count: result.events.length });
        } catch (e) {
          ctx.log("warn", "watch: poll failed", { error: (e as Error).message });
        } finally {
          running = false;
        }
      };
      const stop = ctx.setInterval(() => void tick(), WATCH_POLL_MS);
      setTimeout(() => void tick(), 45_000);
      return stop;
    },
  };
}

export const watchConnector: Connector = {
  id: "watch",
  name: "Page & price watch",
  category: "web",
  description: "Watch web pages or prices and get alerted when they change (polled every 30 minutes).",
  icon: "eye",
  requirements: [],
  status(ctx) {
    const n = readWatches(ctx).length;
    return { state: "ready" as const, detail: n ? `${n} active watch${n === 1 ? "" : "es"}.` : "Ready — no watches yet." };
  },
  tools(): Tool[] {
    return [createTool, listTool, deleteTool, checkTool];
  },
  eventSources(ctx) {
    return [watchEventSource(ctx)];
  },
  async selfTest(ctx) {
    const t0 = Date.now();
    try {
      const snap = snapshotFromHtml("<html><body><main><h1>Hello</h1><span class='price'>$1,299.00</span></main></body></html>", { kind: "price", cssSelector: ".price" });
      return { ok: snap.value === 1299, detail: `selector+number extraction ok (${readWatches(ctx).length} watches configured)`, durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
  guidance: "For prices, always pass a cssSelector that isolates the price element (inspect with http_get or browser_eval first) and a sensible threshold; whole-page watches on dynamic sites fire constantly.",
};
