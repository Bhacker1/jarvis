// crypto connector — CoinGecko public API (no key; ~30 req/min).
import { z } from "zod/v4";
import type { Connector, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { errorFrom, errorResult, fetchJson, fmtNum, textResult } from "../_util/web-fetch";

const API = "https://api.coingecko.com/api/v3";

/** Well-known symbol → CoinGecko id shortcuts (saves a /search round-trip). */
export const KNOWN_IDS: Record<string, string> = {
  btc: "bitcoin",
  eth: "ethereum",
  sol: "solana",
  usdt: "tether",
  usdc: "usd-coin",
  bnb: "binancecoin",
  xrp: "ripple",
  ada: "cardano",
  doge: "dogecoin",
  avax: "avalanche-2",
  dot: "polkadot",
  link: "chainlink",
  matic: "matic-network",
  pol: "polygon-ecosystem-token",
  ltc: "litecoin",
  trx: "tron",
  ton: "the-open-network",
  shib: "shiba-inu",
  uni: "uniswap",
  atom: "cosmos",
  xlm: "stellar",
  near: "near",
  apt: "aptos",
  arb: "arbitrum",
  op: "optimism",
  sui: "sui",
  pepe: "pepe",
  hype: "hyperliquid",
};

interface SearchResp {
  coins?: { id: string; name: string; symbol: string; market_cap_rank?: number | null }[];
}

/** Resolve a user token (symbol, name or id) to a CoinGecko id. */
export async function resolveCoinId(token: string, signal?: AbortSignal): Promise<string | null> {
  const t = token.trim().toLowerCase();
  if (!t) return null;
  if (KNOWN_IDS[t]) return KNOWN_IDS[t]!;
  if (/^[a-z0-9-]+$/.test(t) && t.includes("-")) return t; // already looks like an id
  const data = await fetchJson<SearchResp>(`${API}/search?query=${encodeURIComponent(t)}`, { signal });
  const coins = data.coins ?? [];
  const exactSym = coins.filter((c) => c.symbol.toLowerCase() === t).sort((a, b) => (a.market_cap_rank ?? 1e9) - (b.market_cap_rank ?? 1e9))[0];
  if (exactSym) return exactSym.id;
  const exactName = coins.find((c) => c.name.toLowerCase() === t || c.id === t);
  if (exactName) return exactName.id;
  return coins[0]?.id ?? null;
}

type PriceResp = Record<string, Record<string, number | undefined>>;

const priceSchema = z.object({
  coins: z.array(z.string().min(1).max(40)).min(1).max(15).describe("Coins by symbol, name or CoinGecko id, e.g. ['btc','eth','solana']."),
  vs: z.string().min(2).max(6).default("usd").describe("Quote currency (usd, eur, gbp, btc…). Default usd."),
});
const marketsSchema = z.object({
  limit: z.number().int().min(1).max(50).default(15).describe("How many coins by market cap (default 15)."),
  vs: z.string().min(2).max(6).default("usd").describe("Quote currency. Default usd."),
  order: z.enum(["market_cap_desc", "volume_desc", "price_change_24h_desc", "price_change_24h_asc"]).default("market_cap_desc").describe("Sort order: by market cap, volume, or biggest 24h gainers/losers."),
});

export function formatPrice(id: string, vs: string, row: Record<string, number | undefined>): string {
  const p = row[vs];
  const chg = row[`${vs}_24h_change`];
  const mcap = row[`${vs}_market_cap`];
  const vol = row[`${vs}_24h_vol`];
  if (p == null) return `${id}: no ${vs.toUpperCase()} price`;
  return `${id}: ${fmtNum(p, p < 1 ? 4 : 2)} ${vs.toUpperCase()}${chg != null ? ` (${chg >= 0 ? "+" : ""}${chg.toFixed(2)}% 24h)` : ""}${mcap ? ` · mcap ${fmtNum(mcap)}` : ""}${vol ? ` · vol ${fmtNum(vol)}` : ""}`;
}

async function runPrice(ctx: ToolContext, input: z.infer<typeof priceSchema>): Promise<ToolResult> {
  const vs = input.vs.toLowerCase();
  try {
    const resolved = await Promise.all(input.coins.map(async (c) => ({ token: c, id: await resolveCoinId(c, ctx.signal).catch(() => null) })));
    const ids = resolved.map((r) => r.id).filter((x): x is string => !!x);
    if (!ids.length) return errorResult(`Could not resolve any of: ${input.coins.join(", ")}. Try the full name or the CoinGecko id.`);
    const params = new URLSearchParams({ ids: ids.join(","), vs_currencies: vs, include_24hr_change: "true", include_market_cap: "true", include_24hr_vol: "true", include_last_updated_at: "true" });
    const data = await fetchJson<PriceResp>(`${API}/simple/price?${params}`, { signal: ctx.signal });
    const lines = resolved.map((r) => (r.id && data[r.id] ? formatPrice(r.id, vs, data[r.id]!) : `${r.token}: not found on CoinGecko`));
    const updated = Object.values(data).map((r) => r.last_updated_at).filter((x): x is number => typeof x === "number")[0];
    return textResult(`${lines.join("\n")}${updated ? `\n(as of ${new Date(updated * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC)` : ""}`, `Crypto prices: ${ids.join(", ")}`);
  } catch (e) {
    return errorFrom(e, "CoinGecko request failed");
  }
}

interface MarketRow {
  id: string;
  symbol: string;
  name: string;
  current_price: number | null;
  market_cap: number | null;
  market_cap_rank: number | null;
  total_volume: number | null;
  price_change_percentage_24h: number | null;
  ath?: number | null;
}

async function runMarkets(ctx: ToolContext, input: z.infer<typeof marketsSchema>): Promise<ToolResult> {
  const vs = input.vs.toLowerCase();
  try {
    const params = new URLSearchParams({ vs_currency: vs, order: input.order, per_page: String(input.limit), page: "1", sparkline: "false" });
    const rows = await fetchJson<MarketRow[]>(`${API}/coins/markets?${params}`, { signal: ctx.signal });
    if (!Array.isArray(rows) || !rows.length) return errorResult("CoinGecko returned no market rows.");
    const lines = rows.map((r) => {
      const chg = r.price_change_percentage_24h;
      return `${r.market_cap_rank ?? "-"}. ${r.name} (${r.symbol.toUpperCase()}): ${fmtNum(r.current_price, (r.current_price ?? 1) < 1 ? 4 : 2)} ${vs.toUpperCase()}${chg != null ? ` ${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%` : ""} · mcap ${fmtNum(r.market_cap)} · vol ${fmtNum(r.total_volume)}`;
    });
    return textResult(`Crypto markets (${input.order.replace(/_/g, " ")}, ${vs.toUpperCase()}):\n${lines.join("\n")}`, `${rows.length} crypto markets`);
  } catch (e) {
    return errorFrom(e, "CoinGecko request failed");
  }
}

const priceTool: Tool<z.infer<typeof priceSchema>> = {
  name: "get_crypto_price",
  description: "Current price, 24h change, market cap and volume for one or more cryptocurrencies (CoinGecko, no key). Accepts symbols (btc), names (bitcoin) or ids.",
  inputSchema: priceSchema,
  risk: "read",
  run: runPrice,
};
const marketsTool: Tool<z.infer<typeof marketsSchema>> = {
  name: "get_crypto_markets",
  description: "Crypto market overview: top coins by market cap (or volume / 24h gainers / losers) with price, 24h change, market cap and volume.",
  inputSchema: marketsSchema,
  risk: "read",
  run: runMarkets,
};

export const cryptoConnector: Connector = {
  id: "crypto",
  name: "Crypto",
  category: "data",
  description: "Cryptocurrency prices and market overview from CoinGecko (public API, no key).",
  icon: "bitcoin",
  requirements: [],
  status() {
    return { state: "ready" as const, detail: "No setup needed (public rate limit ~30 req/min)." };
  },
  tools(): Tool[] {
    return [priceTool, marketsTool];
  },
  async selfTest() {
    const t0 = Date.now();
    try {
      const data = await fetchJson<PriceResp>(`${API}/simple/price?ids=bitcoin&vs_currencies=usd`, { timeoutMs: 8000 });
      const p = data.bitcoin?.usd;
      return { ok: typeof p === "number", detail: typeof p === "number" ? `BTC ${p} USD` : "No price in response", durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
};
