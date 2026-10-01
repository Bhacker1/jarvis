// stocks connector — quotes and daily history. Primary: Stooq CSV (no key);
// fallback: Yahoo Finance chart JSON. Pure parsers are exported for tests.
import { z } from "zod/v4";
import type { Connector, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { errorResult, fetchJson, fetchText, fmtNum, textResult, WebFetchError } from "../_util/web-fetch";

export interface Quote {
  symbol: string;
  date: string;
  time?: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
  source: "stooq" | "yahoo";
  currency?: string;
  name?: string;
  previousClose?: number | null;
}

export interface Bar {
  date: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
}

const num = (s: string | undefined): number | null => {
  if (s == null) return null;
  const t = s.trim();
  if (!t || t === "N/D" || t === "-" ) return null;
  const v = Number(t);
  return Number.isFinite(v) ? v : null;
};

/** Split a CSV line (Stooq never quotes, but be tolerant of simple quotes). */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      q = !q;
      continue;
    }
    if (ch === "," && !q) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

/** Parse the Stooq quote CSV (header: Symbol,Date,Time,Open,High,Low,Close,Volume). Returns null for "N/D". */
export function parseStooqQuote(csv: string): Quote | null {
  const lines = csv.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return null;
  const header = splitCsvLine(lines[0]!).map((h) => h.toLowerCase());
  const row = splitCsvLine(lines[1]!);
  const col = (name: string) => row[header.indexOf(name)];
  const symbol = col("symbol") ?? "";
  const date = col("date") ?? "";
  const close = num(col("close"));
  if (!symbol || date === "N/D" || close == null) return null;
  return {
    symbol: symbol.toUpperCase(),
    date,
    time: col("time") && col("time") !== "N/D" ? col("time") : undefined,
    open: num(col("open")),
    high: num(col("high")),
    low: num(col("low")),
    close,
    volume: num(col("volume")),
    source: "stooq",
  };
}

/** Parse Stooq daily history CSV (Date,Open,High,Low,Close,Volume), oldest first as served. */
export function parseStooqHistory(csv: string): Bar[] {
  const lines = csv.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return [];
  const header = splitCsvLine(lines[0]!).map((h) => h.toLowerCase());
  const idx = (n: string) => header.indexOf(n);
  const bars: Bar[] = [];
  for (const line of lines.slice(1)) {
    const r = splitCsvLine(line);
    const date = r[idx("date")];
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    bars.push({ date, open: num(r[idx("open")]), high: num(r[idx("high")]), low: num(r[idx("low")]), close: num(r[idx("close")]), volume: num(r[idx("volume")]) });
  }
  return bars;
}

/** Map a user symbol to Stooq's convention: plain US tickers get ".us"; "^SPX"/"btc.v"-style pass through. */
export function toStooqSymbol(symbol: string): string {
  const s = symbol.trim().toLowerCase();
  if (!s) return s;
  if (s.startsWith("^") || s.includes(".")) return s;
  if (/^[a-z]{6}$/.test(s) && /usd|eur|gbp|jpy|chf|cad|aud/.test(s)) return s; // forex pairs like eurusd
  return `${s}.us`;
}

/** Map a user symbol to Yahoo's convention: strip Stooq ".us"; "^spx"→"^GSPC" is left to the user. */
export function toYahooSymbol(symbol: string): string {
  const s = symbol.trim().toUpperCase();
  return s.endsWith(".US") ? s.slice(0, -3) : s;
}

interface YahooChart {
  chart?: {
    result?: {
      meta?: { symbol?: string; currency?: string; regularMarketPrice?: number; previousClose?: number; chartPreviousClose?: number; regularMarketTime?: number; shortName?: string; longName?: string; exchangeName?: string };
      timestamp?: number[];
      indicators?: { quote?: { open?: (number | null)[]; high?: (number | null)[]; low?: (number | null)[]; close?: (number | null)[]; volume?: (number | null)[] }[] };
    }[];
    error?: { code?: string; description?: string } | null;
  };
}

/** Parse the Yahoo chart payload into bars (oldest first) + a quote from meta. Pure. */
export function parseYahooChart(data: YahooChart): { quote: Quote | null; bars: Bar[] } {
  const r = data.chart?.result?.[0];
  if (!r) return { quote: null, bars: [] };
  const q = r.indicators?.quote?.[0] ?? {};
  const ts = r.timestamp ?? [];
  const bars: Bar[] = ts.map((t, i) => ({
    date: new Date(t * 1000).toISOString().slice(0, 10),
    open: q.open?.[i] ?? null,
    high: q.high?.[i] ?? null,
    low: q.low?.[i] ?? null,
    close: q.close?.[i] ?? null,
    volume: q.volume?.[i] ?? null,
  }));
  const m = r.meta ?? {};
  const last = bars[bars.length - 1];
  const quote: Quote | null =
    m.regularMarketPrice != null || last
      ? {
          symbol: (m.symbol ?? "").toUpperCase(),
          date: m.regularMarketTime ? new Date(m.regularMarketTime * 1000).toISOString().slice(0, 10) : last?.date ?? "",
          open: last?.open ?? null,
          high: last?.high ?? null,
          low: last?.low ?? null,
          close: m.regularMarketPrice ?? last?.close ?? null,
          volume: last?.volume ?? null,
          source: "yahoo",
          currency: m.currency,
          name: m.longName ?? m.shortName,
          previousClose: m.previousClose ?? m.chartPreviousClose ?? null,
        }
      : null;
  return { quote, bars };
}

/**
 * Stooq intermittently fronts its CSV endpoints with a JavaScript proof-of-work
 * challenge (or 404s them). When we see that, skip Stooq for a while so every
 * quote does not pay a wasted round-trip before the Yahoo fallback.
 */
let stooqBlockedUntil = 0;
const STOOQ_COOLDOWN_MS = 60 * 60_000;

/** True when the body is Stooq's anti-bot page rather than CSV. Pure. */
export function isStooqChallenge(body: string): boolean {
  return /requires JavaScript to verify your browser|<!DOCTYPE html|<html/i.test(body.slice(0, 400));
}

function stooqAvailable(): boolean {
  return Date.now() >= stooqBlockedUntil;
}

function markStooqBlocked(): void {
  stooqBlockedUntil = Date.now() + STOOQ_COOLDOWN_MS;
}

async function stooqFetch(url: string, signal?: AbortSignal): Promise<string> {
  if (!stooqAvailable()) throw new Error("Stooq temporarily skipped (anti-bot challenge seen recently)");
  try {
    const csv = await fetchText(url, { signal });
    if (isStooqChallenge(csv)) {
      markStooqBlocked();
      throw new Error("Stooq is serving a JavaScript anti-bot challenge");
    }
    return csv;
  } catch (e) {
    if (e instanceof WebFetchError && e.status === 404) markStooqBlocked();
    throw e;
  }
}

async function stooqQuote(symbol: string, signal?: AbortSignal): Promise<Quote | null> {
  const csv = await stooqFetch(`https://stooq.com/q/l/?s=${encodeURIComponent(toStooqSymbol(symbol))}&f=sd2t2ohlcv&h&e=csv`, signal);
  return parseStooqQuote(csv);
}

async function stooqHistory(symbol: string, signal?: AbortSignal): Promise<Bar[]> {
  const csv = await stooqFetch(`https://stooq.com/q/d/l/?s=${encodeURIComponent(toStooqSymbol(symbol))}&i=d`, signal);
  return parseStooqHistory(csv);
}

async function yahooChart(symbol: string, range: string, interval: string, signal?: AbortSignal): Promise<{ quote: Quote | null; bars: Bar[] }> {
  const params = new URLSearchParams({ range, interval, includePrePost: "false" });
  const data = await fetchJson<YahooChart>(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(toYahooSymbol(symbol))}?${params}`, { signal });
  if (data.chart?.error) throw new Error(data.chart.error.description ?? data.chart.error.code ?? "Yahoo error");
  return parseYahooChart(data);
}

/** Price formatting: trims float noise from Yahoo (330.79998779296875 → 330.8). */
export const px = (n: number | null | undefined): string => {
  if (n == null || !Number.isFinite(n)) return "n/a";
  const digits = Math.abs(n) < 1 ? 4 : 2;
  return String(Number(n.toFixed(digits)));
};

export function formatQuote(q: Quote): string {
  const chg = q.previousClose != null && q.close != null ? q.close - q.previousClose : q.open != null && q.close != null ? q.close - q.open : null;
  const base = q.previousClose ?? q.open;
  const pct = chg != null && base ? (chg / base) * 100 : null;
  const chgStr = chg != null ? ` (${chg >= 0 ? "+" : ""}${chg.toFixed(2)}${pct != null ? `, ${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%` : ""}${q.previousClose != null ? " vs prev close" : " vs open"})` : "";
  return [
    `${q.symbol}${q.name ? ` — ${q.name}` : ""}: ${px(q.close)}${q.currency ? ` ${q.currency}` : ""}${chgStr}`,
    `as of ${q.date}${q.time ? ` ${q.time}` : ""} · open ${px(q.open)} · high ${px(q.high)} · low ${px(q.low)} · volume ${fmtNum(q.volume, 1)} · source ${q.source}`,
  ].join("\n");
}

export function formatBars(symbol: string, bars: Bar[], source: string): string {
  if (!bars.length) return `No history for ${symbol}.`;
  const first = bars[0]!;
  const last = bars[bars.length - 1]!;
  const chg = first.close != null && last.close != null ? ((last.close - first.close) / first.close) * 100 : null;
  const hi = Math.max(...bars.map((b) => b.high ?? -Infinity));
  const lo = Math.min(...bars.map((b) => b.low ?? Infinity));
  const head = `${symbol.toUpperCase()} daily history ${first.date} → ${last.date} (${bars.length} bars, ${source}): ${px(first.close)} → ${px(last.close)}${chg != null ? ` (${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%)` : ""}, range ${Number.isFinite(lo) ? px(lo) : "n/a"}–${Number.isFinite(hi) ? px(hi) : "n/a"}`;
  const rows = bars.map((b) => `${b.date}  O ${px(b.open)}  H ${px(b.high)}  L ${px(b.low)}  C ${px(b.close)}  V ${fmtNum(b.volume, 1)}`);
  return `${head}\n${rows.join("\n")}`;
}

const quoteSchema = z.object({
  symbols: z.array(z.string().min(1).max(20)).min(1).max(10).describe("Ticker symbols, e.g. ['AAPL','MSFT','^SPX','BTC.V']. Plain US tickers need no suffix; use Stooq suffixes for other exchanges (e.g. 'VOD.UK', 'SAP.DE')."),
});
const historySchema = z.object({
  symbol: z.string().min(1).max(20).describe("Ticker symbol (see get_stock_quote)."),
  days: z.number().int().min(2).max(365).default(30).describe("How many most-recent trading days to return (default 30)."),
});

async function runQuote(ctx: ToolContext, input: z.infer<typeof quoteSchema>): Promise<ToolResult> {
  const results = await Promise.all(
    input.symbols.map(async (sym) => {
      try {
        const q = await stooqQuote(sym, ctx.signal);
        if (q) return formatQuote(q);
      } catch (e) {
        ctx.log("debug", "stooq quote failed, trying yahoo", { error: (e as Error).message });
      }
      try {
        const { quote } = await yahooChart(sym, "5d", "1d", ctx.signal);
        if (quote) return formatQuote(quote);
        return `${sym.toUpperCase()}: no data from Stooq or Yahoo (check the symbol / exchange suffix).`;
      } catch (e) {
        return `${sym.toUpperCase()}: unavailable — ${(e as Error).message}`;
      }
    }),
  );
  const anyOk = results.some((r) => !/unavailable|no data/.test(r));
  const text = results.join("\n\n");
  return anyOk ? textResult(text, `Quotes for ${input.symbols.map((s) => s.toUpperCase()).join(", ")}`) : errorResult(text);
}

async function runHistory(ctx: ToolContext, input: z.infer<typeof historySchema>): Promise<ToolResult> {
  let bars: Bar[] = [];
  let source = "stooq";
  try {
    bars = await stooqHistory(input.symbol, ctx.signal);
  } catch (e) {
    ctx.log("debug", "stooq history failed", { error: (e as Error).message });
  }
  if (!bars.length) {
    try {
      const range = input.days <= 5 ? "5d" : input.days <= 30 ? "1mo" : input.days <= 90 ? "3mo" : input.days <= 180 ? "6mo" : "1y";
      bars = (await yahooChart(input.symbol, range, "1d", ctx.signal)).bars;
      source = "yahoo";
    } catch (e) {
      return errorResult(`No history for ${input.symbol.toUpperCase()} from Stooq or Yahoo: ${(e as Error).message}`);
    }
  }
  if (!bars.length) return errorResult(`No history for ${input.symbol.toUpperCase()} (check the symbol).`);
  const slice = bars.slice(-input.days);
  return textResult(formatBars(input.symbol, slice, source), `${slice.length} bars for ${input.symbol.toUpperCase()}`);
}

const quoteTool: Tool<z.infer<typeof quoteSchema>> = {
  name: "get_stock_quote",
  description: "Latest price for one or more stocks, ETFs, indices or FX pairs (daily/delayed data from Stooq, Yahoo fallback; no key). Returns last price, change vs previous close/open, OHLC, volume and timestamp.",
  inputSchema: quoteSchema,
  risk: "read",
  run: runQuote,
};
const historyTool: Tool<z.infer<typeof historySchema>> = {
  name: "get_stock_history",
  description: "Daily OHLCV history for a symbol over the last N trading days (default 30, max 365), with the period change and range. Use for trends, comparisons or simple charts.",
  inputSchema: historySchema,
  risk: "read",
  run: runHistory,
};

export const stocksConnector: Connector = {
  id: "stocks",
  name: "Stocks",
  category: "data",
  description: "Stock, ETF, index and FX quotes plus daily history (Stooq CSV with Yahoo fallback, no key).",
  icon: "trending-up",
  requirements: [],
  status() {
    return { state: "ready" as const, detail: "No setup needed (delayed public data)." };
  },
  tools(): Tool[] {
    return [quoteTool, historyTool];
  },
  async selfTest() {
    const t0 = Date.now();
    let stooqNote = "";
    try {
      const q = await stooqQuote("AAPL");
      if (q) return { ok: true, detail: `Stooq AAPL ${px(q.close)} (${q.date})`, durationMs: Date.now() - t0 };
      stooqNote = "Stooq returned no data";
    } catch (e) {
      stooqNote = `Stooq unavailable (${(e as Error).message})`;
    }
    try {
      const y = await yahooChart("AAPL", "5d", "1d");
      return { ok: !!y.quote, detail: y.quote ? `${stooqNote}; Yahoo fallback AAPL ${px(y.quote.close)}` : `${stooqNote}; Yahoo returned no data`, durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: `${stooqNote}; Yahoo failed: ${(e as Error).message}`, durationMs: Date.now() - t0 };
    }
  },
  guidance: "Quotes are end-of-day/delayed, not real-time; say so when precision matters. Index symbols: ^SPX / ^GSPC (S&P 500), ^DJI, ^NDQ / ^IXIC.",
};
