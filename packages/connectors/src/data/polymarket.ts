// polymarket connector — read-only access to the public Gamma API (no key, no trading).
import { z } from "zod/v4";
import type { Connector, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { errorFrom, errorResult, fetchJson, fmtNum, textResult } from "../_util/web-fetch";

const GAMMA = "https://gamma-api.polymarket.com";

export interface GammaMarket {
  id?: string;
  question?: string;
  slug?: string;
  outcomes?: string | string[];
  outcomePrices?: string | string[];
  volume?: string | number;
  volume24hr?: string | number;
  liquidity?: string | number;
  endDate?: string;
  closed?: boolean;
  active?: boolean;
  description?: string;
  events?: { slug?: string; title?: string }[];
  groupItemTitle?: string;
}

/** Gamma returns outcomes/prices as JSON-encoded strings; normalise. Pure. */
export function parseList(v: string | string[] | undefined): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v !== "string") return [];
  try {
    const parsed = JSON.parse(v);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return v.split(",").map((s) => s.trim()).filter(Boolean);
  }
}

export function marketUrl(m: GammaMarket): string {
  const ev = m.events?.[0]?.slug;
  return ev ? `https://polymarket.com/event/${ev}` : m.slug ? `https://polymarket.com/market/${m.slug}` : "https://polymarket.com";
}

/** One-line probability rendering: "Yes 63% / No 37%". Pure. */
export function formatOdds(m: GammaMarket): string {
  const outcomes = parseList(m.outcomes);
  const prices = parseList(m.outcomePrices).map(Number);
  if (!outcomes.length || !prices.length) return "no prices";
  return outcomes.map((o, i) => `${o} ${Number.isFinite(prices[i]!) ? `${Math.round(prices[i]! * 100)}%` : "?"}`).join(" / ");
}

export function formatMarket(m: GammaMarket, i?: number, withDescription = false): string {
  const title = m.question ?? m.groupItemTitle ?? m.slug ?? "(untitled)";
  const end = m.endDate ? ` · ends ${m.endDate.slice(0, 10)}` : "";
  const head = `${i != null ? `${i + 1}. ` : ""}${title}\n   ${formatOdds(m)} · vol ${fmtNum(m.volume)} (24h ${fmtNum(m.volume24hr)}) · liq ${fmtNum(m.liquidity)}${end}${m.closed ? " · CLOSED" : ""}\n   ${marketUrl(m)}`;
  if (withDescription && m.description) return `${head}\n   ${m.description.replace(/\s+/g, " ").slice(0, 600)}`;
  return head;
}

const listSchema = z.object({
  limit: z.number().int().min(1).max(50).default(15).describe("How many markets (default 15)."),
  order: z.enum(["volume24hr", "volume", "liquidity", "endDate"]).default("volume24hr").describe("Sort key: 24h volume (default), total volume, liquidity or soonest end date."),
  includeClosed: z.boolean().default(false).describe("Include resolved/closed markets (default false)."),
});
const searchSchema = z.object({
  query: z.string().min(1).max(200).describe("Keywords from the market question (e.g. 'Fed rate cut', 'Bitcoin 100k') or an exact market/event slug from a polymarket.com URL."),
  limit: z.number().int().min(1).max(30).default(10).describe("Max matches (default 10)."),
});

async function listMarkets(params: Record<string, string>, signal?: AbortSignal): Promise<GammaMarket[]> {
  const data = await fetchJson<GammaMarket[]>(`${GAMMA}/markets?${new URLSearchParams(params)}`, { signal });
  return Array.isArray(data) ? data : [];
}

async function runList(ctx: ToolContext, input: z.infer<typeof listSchema>): Promise<ToolResult> {
  try {
    const params: Record<string, string> = { limit: String(input.limit), order: input.order, ascending: input.order === "endDate" ? "true" : "false", active: "true" };
    if (!input.includeClosed) params.closed = "false";
    const rows = await listMarkets(params, ctx.signal);
    if (!rows.length) return errorResult("Polymarket returned no markets.");
    return textResult(`Polymarket markets by ${input.order}:\n${rows.map((m, i) => formatMarket(m, i)).join("\n")}`, `${rows.length} Polymarket markets`);
  } catch (e) {
    return errorFrom(e, "Polymarket request failed");
  }
}

/** Score a market against keywords: count of query words present in question/slug/description. Pure. */
export function scoreMatch(m: GammaMarket, words: string[]): number {
  const hay = `${m.question ?? ""} ${m.slug ?? ""} ${m.groupItemTitle ?? ""} ${m.events?.map((e) => e.title ?? "").join(" ") ?? ""}`.toLowerCase();
  let score = 0;
  for (const w of words) if (hay.includes(w)) score += w.length > 3 ? 2 : 1;
  if (words.length && hay.includes(words.join(" "))) score += 3;
  return score;
}

async function runSearch(ctx: ToolContext, input: z.infer<typeof searchSchema>): Promise<ToolResult> {
  const q = input.query.trim();
  try {
    // 1) Slug lookups (market slug, then event slug).
    const slug = q.replace(/^https?:\/\/polymarket\.com\/(?:event|market)\//i, "").split(/[/?#]/)[0]!;
    if (/^[a-z0-9-]+$/i.test(slug) && slug.includes("-")) {
      const bySlug = await listMarkets({ slug: slug.toLowerCase() }, ctx.signal).catch(() => []);
      if (bySlug.length) return textResult(formatMarket(bySlug[0]!, undefined, true), `Polymarket: ${bySlug[0]!.question ?? slug}`);
      const events = await fetchJson<{ markets?: GammaMarket[]; title?: string }[]>(`${GAMMA}/events?slug=${encodeURIComponent(slug.toLowerCase())}`, { signal: ctx.signal }).catch(() => []);
      const ev = Array.isArray(events) ? events[0] : undefined;
      if (ev?.markets?.length) {
        const ms = ev.markets.slice(0, input.limit);
        return textResult(`${ev.title ?? slug}:\n${ms.map((m, i) => formatMarket(m, i)).join("\n")}`, `Polymarket event: ${ev.title ?? slug}`);
      }
    }
    // 2) Keyword search over the most active open markets (Gamma has no full-text endpoint we can rely on).
    const words = q.toLowerCase().split(/[^a-z0-9$.%]+/).filter((w) => w.length > 1);
    const pool = await listMarkets({ limit: "300", order: "volume24hr", ascending: "false", closed: "false", active: "true" }, ctx.signal);
    const scored = pool
      .map((m) => ({ m, s: scoreMatch(m, words) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s || Number(b.m.volume24hr ?? 0) - Number(a.m.volume24hr ?? 0))
      .slice(0, input.limit);
    if (!scored.length) return textResult(`No open Polymarket markets match "${q}" among the 300 most active. Try different keywords or the exact slug from the polymarket.com URL.`, "0 Polymarket matches");
    return textResult(`Polymarket markets matching "${q}":\n${scored.map((x, i) => formatMarket(x.m, i)).join("\n")}`, `${scored.length} Polymarket matches`);
  } catch (e) {
    return errorFrom(e, "Polymarket search failed");
  }
}

const listTool: Tool<z.infer<typeof listSchema>> = {
  name: "polymarket_markets",
  description: "List the most active Polymarket prediction markets (by 24h volume, total volume, liquidity or soonest end) with current outcome probabilities, volume and links. Read-only.",
  inputSchema: listSchema,
  risk: "read",
  run: runList,
};
const searchTool: Tool<z.infer<typeof searchSchema>> = {
  name: "polymarket_search",
  description: "Find Polymarket markets by keywords in the question, or look up an exact market/event slug (from a polymarket.com URL) to get its probabilities, volume, end date and description. Read-only — no trading.",
  inputSchema: searchSchema,
  risk: "read",
  run: runSearch,
};

export const polymarketConnector: Connector = {
  id: "polymarket",
  name: "Polymarket",
  category: "data",
  description: "Prediction-market odds from Polymarket's public Gamma API (read-only, no key).",
  icon: "percent",
  requirements: [],
  status() {
    return { state: "ready" as const, detail: "No setup needed (read-only)." };
  },
  tools(): Tool[] {
    return [listTool, searchTool];
  },
  async selfTest() {
    const t0 = Date.now();
    try {
      const rows = await listMarkets({ limit: "1", closed: "false", order: "volume24hr", ascending: "false" });
      return { ok: rows.length > 0, detail: rows.length ? `Gamma ok: "${rows[0]!.question ?? rows[0]!.slug}"` : "Gamma returned no markets", durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
  guidance: "Outcome prices are probabilities (0–1 → %). Quote them as market-implied odds, not predictions of your own.",
};
