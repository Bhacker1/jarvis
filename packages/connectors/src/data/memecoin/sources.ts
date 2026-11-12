// memecoin connector — public, key-less data sources. READ-ONLY HTTP GETs.
//
//   DexScreener  token-profiles/latest, token-boosts/latest  (discovery, 60 req/min)
//                tokens/v1/solana/{mint,…}  up to 30 mints   (pairs, 300 req/min)
//                latest/dex/pairs/solana/{pair}              (resolve a pair URL → mint)
//   RugCheck     v1/tokens/{mint}/report/summary + /report   (cached 10 min; 429/5xx → null)
//   pump.fun     frontend-api.pump.fun/coins (optional; WAF-blocked → logged once, skipped)
//
// Parsers are pure and exported for tests. Fetchers never throw: a failing source
// yields null/[] so a scan always completes with whatever facts are available.
import { fetchJson, WebFetchError, webFetch } from "../../_util/web-fetch";
import type { DexFacts, RugFacts, RugRisk } from "./types";

export const DEXSCREENER = "https://api.dexscreener.com";
export const RUGCHECK = "https://api.rugcheck.xyz/v1";
export const PUMPFUN = "https://frontend-api.pump.fun";
/** DexScreener accepts at most 30 mints per tokens/v1 call. */
export const DEX_BATCH = 30;
export const RUGCHECK_CACHE_MS = 10 * 60_000;

type Logger = (level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
const noop: Logger = () => {};

// ---------------------------------------------------------------------------
// Rate limiting: a minimum spacing per bucket, honoured process-wide.
// ---------------------------------------------------------------------------
export class RateLimiter {
  private next = 0;
  constructor(private readonly perMinute: number) {}
  /** Resolves when the next request may go out. */
  async wait(signal?: AbortSignal): Promise<void> {
    const spacing = Math.ceil(60_000 / this.perMinute);
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + spacing;
    const delay = at - now;
    if (delay > 0) await sleep(delay, signal);
  }
}
export const dexDiscoveryLimiter = new RateLimiter(60);
export const dexTokensLimiter = new RateLimiter(300);
/** RugCheck publishes no limit; stay polite. */
export const rugcheckLimiter = new RateLimiter(120);

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((res) => {
    const t = setTimeout(res, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), res()), { once: true });
  });
}

const num = (v: unknown): number | undefined => {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
};
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Base58 Solana address (32–44 chars, no 0/O/I/l). */
export const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const isMint = (s: string): boolean => MINT_RE.test(s);

// ---------------------------------------------------------------------------
// DexScreener
// ---------------------------------------------------------------------------
export interface DexProfile {
  chainId?: string;
  tokenAddress?: string;
  url?: string;
  description?: string;
  links?: { type?: string; label?: string; url?: string }[];
}

/** Solana mints from a profiles/boosts payload, in order, de-duplicated. Pure. */
export function parseDexDiscovery(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of raw as DexProfile[]) {
    if (!isRec(p) || p.chainId !== "solana") continue;
    const mint = str(p.tokenAddress);
    if (!mint || !isMint(mint) || seen.has(mint)) continue;
    seen.add(mint);
    out.push(mint);
  }
  return out;
}

export interface DexPair {
  chainId?: string;
  dexId?: string;
  url?: string;
  pairAddress?: string;
  baseToken?: { address?: string; name?: string; symbol?: string };
  quoteToken?: { address?: string; symbol?: string };
  priceUsd?: string | number;
  txns?: Record<string, { buys?: number; sells?: number }>;
  volume?: Record<string, number>;
  liquidity?: { usd?: number; base?: number; quote?: number };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number;
  info?: { websites?: { url?: string; label?: string }[]; socials?: { url?: string; type?: string }[] };
}

/** Normalise one DexScreener pair into DexFacts. Pure. */
export function pairToFacts(p: DexPair): DexFacts {
  const websites = (p.info?.websites ?? []).map((w) => str(w?.url)).filter((u): u is string => !!u);
  const socials = (p.info?.socials ?? []).map((s) => str(s?.url) ?? str(s?.type)).filter((u): u is string => !!u);
  return {
    pairAddress: str(p.pairAddress),
    dexId: str(p.dexId),
    url: str(p.url),
    symbol: str(p.baseToken?.symbol),
    name: str(p.baseToken?.name),
    priceUsd: num(p.priceUsd),
    liquidityUsd: num(p.liquidity?.usd),
    volumeH24: num(p.volume?.h24),
    volumeH1: num(p.volume?.h1),
    buysH1: num(p.txns?.h1?.buys),
    sellsH1: num(p.txns?.h1?.sells),
    pairCreatedAt: num(p.pairCreatedAt),
    fdv: num(p.fdv) ?? num(p.marketCap),
    websites,
    socials,
  };
}

/**
 * Group a tokens/v1 payload by base mint, keeping the most liquid Solana pair per
 * mint (a token often has several pools). Pure.
 */
export function parseDexPairs(raw: unknown): Map<string, DexFacts> {
  const out = new Map<string, DexFacts>();
  const rows: DexPair[] = Array.isArray(raw) ? raw : isRec(raw) && Array.isArray(raw.pairs) ? (raw.pairs as DexPair[]) : [];
  for (const row of rows) {
    // Check the shape without letting isRec() narrow the typed row to an index signature.
    if (!isRec(row)) continue;
    const p: DexPair = row;
    if (p.chainId && p.chainId !== "solana") continue;
    const mint = str(p.baseToken?.address);
    if (!mint) continue;
    const facts = pairToFacts(p);
    const prev = out.get(mint);
    if (!prev || (facts.liquidityUsd ?? 0) > (prev.liquidityUsd ?? 0)) out.set(mint, facts);
  }
  return out;
}

export interface DexClientOptions {
  signal?: AbortSignal;
  log?: Logger;
}

/** New Solana mints from token-profiles + token-boosts (boosts first: they are the "hot" ones). */
export async function discoverDexMints(opts: DexClientOptions = {}): Promise<{ mints: string[]; source: Map<string, string> }> {
  const log = opts.log ?? noop;
  const source = new Map<string, string>();
  const order: string[] = [];
  for (const [path, label] of [
    ["/token-boosts/latest/v1", "dexscreener:boosts"],
    ["/token-profiles/latest/v1", "dexscreener:profiles"],
  ] as const) {
    try {
      await dexDiscoveryLimiter.wait(opts.signal);
      const raw = await fetchJson<unknown>(`${DEXSCREENER}${path}`, { signal: opts.signal, timeoutMs: 15_000 });
      for (const m of parseDexDiscovery(raw)) {
        if (source.has(m)) continue;
        source.set(m, label);
        order.push(m);
      }
    } catch (e) {
      log("warn", `dexscreener ${path} failed: ${(e as Error).message}`);
    }
  }
  return { mints: order, source };
}

/** Pair facts for up to 30 mints per request; missing mints are simply absent. Never throws. */
export async function fetchDexTokens(mints: string[], opts: DexClientOptions = {}): Promise<Map<string, DexFacts>> {
  const log = opts.log ?? noop;
  const out = new Map<string, DexFacts>();
  const unique = [...new Set(mints.filter(isMint))];
  for (let i = 0; i < unique.length; i += DEX_BATCH) {
    const batch = unique.slice(i, i + DEX_BATCH);
    try {
      await dexTokensLimiter.wait(opts.signal);
      const raw = await fetchJson<unknown>(`${DEXSCREENER}/tokens/v1/solana/${batch.join(",")}`, { signal: opts.signal, timeoutMs: 15_000 });
      for (const [mint, facts] of parseDexPairs(raw)) out.set(mint, facts);
    } catch (e) {
      log("warn", `dexscreener tokens batch failed: ${(e as Error).message}`, { mints: batch.length });
    }
  }
  return out;
}

/** Resolve a DexScreener pair address to its base mint (for pasted pair URLs). Null when unknown. */
export async function resolveDexPair(pairAddress: string, opts: DexClientOptions = {}): Promise<string | null> {
  try {
    await dexTokensLimiter.wait(opts.signal);
    const raw = await fetchJson<unknown>(`${DEXSCREENER}/latest/dex/pairs/solana/${pairAddress}`, { signal: opts.signal, timeoutMs: 15_000 });
    const pairs = isRec(raw) && Array.isArray(raw.pairs) ? (raw.pairs as DexPair[]) : isRec(raw) && isRec(raw.pair) ? [raw.pair as DexPair] : [];
    const mint = str(pairs[0]?.baseToken?.address);
    return mint && isMint(mint) ? mint : null;
  } catch (e) {
    (opts.log ?? noop)("debug", `dexscreener pair lookup failed: ${(e as Error).message}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// RugCheck
// ---------------------------------------------------------------------------
export interface RugSummaryRaw {
  score?: number;
  score_normalised?: number;
  risks?: { name?: string; level?: string; description?: string; value?: string; score?: number }[];
  lpLockedPct?: number;
}

export interface RugReportRaw extends RugSummaryRaw {
  mint?: string;
  mintAuthority?: string | null;
  freezeAuthority?: string | null;
  creator?: string | null;
  creatorBalance?: number;
  creatorTokens?: unknown[] | null;
  topHolders?: { address?: string; owner?: string; pct?: number; insider?: boolean }[];
  knownAccounts?: Record<string, { name?: string; type?: string }>;
  markets?: { pubkey?: string; lp?: { lpLockedPct?: number; lpLocked?: number; lpUnlocked?: number; lpTotalSupply?: number } }[];
  totalHolders?: number;
  totalMarketLiquidity?: number;
  token?: { supply?: number; decimals?: number; mintAuthority?: string | null; freezeAuthority?: string | null };
  rugged?: boolean;
}

/** Known Solana burn / incinerator addresses. */
export const BURN_ADDRESSES = new Set(["1nc1nerator11111111111111111111111111111111", "11111111111111111111111111111111", "1111111111111111111111111111111111111111111"]);

function parseRisks(raw: unknown): RugRisk[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(isRec)
    .map((r) => ({ name: str(r.name) ?? "unnamed risk", level: (str(r.level) ?? "unknown").toLowerCase(), description: str(r.description) ?? str(r.value) ?? "" }));
}

/** Summary-only facts (authorities unknown, LP pct when present). Pure. */
export function parseRugSummary(raw: unknown): RugFacts | null {
  if (!isRec(raw)) return null;
  const r = raw as RugSummaryRaw;
  return {
    score: num(r.score_normalised) ?? num(r.score),
    risks: parseRisks(r.risks),
    lpLockedPct: num(r.lpLockedPct),
    fullReport: false,
  };
}

/** Full-report facts. Authorities: null = revoked, string = still set, undefined = field missing. Pure. */
export function parseRugReport(raw: unknown): RugFacts | null {
  if (!isRec(raw)) return null;
  const r = raw as RugReportRaw;
  const summary = parseRugSummary(raw)!;
  const authority = (v: unknown): string | null | undefined => (v === null ? null : typeof v === "string" ? (v.trim() ? v : null) : undefined);
  const mintAuthority = "mintAuthority" in r ? authority(r.mintAuthority) : authority(r.token?.mintAuthority);
  const freezeAuthority = "freezeAuthority" in r ? authority(r.freezeAuthority) : authority(r.token?.freezeAuthority);

  type RugMarket = NonNullable<RugReportRaw["markets"]>[number];
  const markets: RugMarket[] = Array.isArray(r.markets) ? r.markets.filter((m): m is RugMarket => isRec(m)) : [];
  const marketAddresses = markets.map((m) => str(m.pubkey)).filter((s): s is string => !!s);
  // LP: take the worst pool (lowest locked pct) so one unlocked pool cannot hide behind a locked one.
  const lpPcts = markets.map((m) => num(m.lp?.lpLockedPct)).filter((n): n is number => n !== undefined);
  const lpLockedPct = lpPcts.length ? Math.min(...lpPcts) : summary.lpLockedPct;
  const lpBurned = markets.some((m) => {
    const total = num(m.lp?.lpTotalSupply);
    const locked = num(m.lp?.lpLocked);
    return total !== undefined && total > 0 && locked !== undefined && locked >= total * 0.9999 && num(m.lp?.lpUnlocked) === 0;
  });

  const topHolders = Array.isArray(r.topHolders)
    ? r.topHolders
        .filter(isRec)
        .map((h) => ({ address: str(h.address) ?? "", owner: str(h.owner), pct: num(h.pct) ?? 0, insider: h.insider === true }))
        .filter((h) => h.address)
    : undefined;

  const creator = r.creator === null ? null : str(r.creator);
  let creatorPct: number | undefined;
  if (creator && topHolders) {
    const held = topHolders.filter((h) => h.owner === creator || h.address === creator).reduce((s, h) => s + h.pct, 0);
    // Creator absent from the top holders list ⇒ holds less than the smallest listed holder.
    creatorPct = held > 0 ? held : topHolders.length ? Math.min(...topHolders.map((h) => h.pct)) : undefined;
  }
  // creatorBalance is raw units; convert with supply/decimals when both are present.
  if (creatorPct === undefined && num(r.creatorBalance) !== undefined && num(r.token?.supply)) {
    creatorPct = (num(r.creatorBalance)! / num(r.token!.supply)!) * 100;
  }

  return {
    ...summary,
    mintAuthority,
    freezeAuthority,
    lpLockedPct,
    lpBurned: lpBurned || undefined,
    topHolders,
    knownAccounts: isRec(r.knownAccounts) ? (r.knownAccounts as RugFacts["knownAccounts"]) : undefined,
    marketAddresses,
    creator,
    creatorPct,
    creatorTokenCount: Array.isArray(r.creatorTokens) ? r.creatorTokens.filter(Boolean).length : undefined,
    totalHolders: num(r.totalHolders),
    totalMarketLiquidity: num(r.totalMarketLiquidity),
    fullReport: true,
  };
}

interface CacheEntry {
  at: number;
  facts: RugFacts | null;
}
const rugCache = new Map<string, CacheEntry>();

/** Test hook. */
export function clearRugCache(): void {
  rugCache.clear();
}

async function getJsonOrNull(url: string, signal?: AbortSignal, log: Logger = noop): Promise<unknown | null> {
  try {
    const res = await webFetch(url, { signal, timeoutMs: 20_000, headers: { accept: "application/json" } });
    if (!res.ok) {
      log(res.status === 429 || res.status >= 500 ? "debug" : "warn", `rugcheck ${res.status} for ${url.split("/tokens/")[1] ?? url}`);
      return null;
    }
    return JSON.parse(res.text);
  } catch (e) {
    log("debug", `rugcheck unreachable: ${e instanceof WebFetchError ? e.message : String(e)}`);
    return null;
  }
}

/**
 * RugCheck facts for a mint: full report when it answers, else the summary, else
 * null. Cached for 10 minutes per mint (including negative results, so a 429 does
 * not hammer the API). Never throws.
 */
export async function fetchRugFacts(mint: string, opts: DexClientOptions & { now?: number } = {}): Promise<RugFacts | null> {
  const now = opts.now ?? Date.now();
  const hit = rugCache.get(mint);
  if (hit && now - hit.at < RUGCHECK_CACHE_MS) return hit.facts;
  const log = opts.log ?? noop;
  let facts: RugFacts | null = null;
  await rugcheckLimiter.wait(opts.signal);
  const summary = parseRugSummary(await getJsonOrNull(`${RUGCHECK}/tokens/${mint}/report/summary`, opts.signal, log));
  if (!opts.signal?.aborted) {
    await rugcheckLimiter.wait(opts.signal);
    const full = parseRugReport(await getJsonOrNull(`${RUGCHECK}/tokens/${mint}/report`, opts.signal, log));
    if (full) facts = summary ? { ...full, risks: full.risks.length ? full.risks : summary.risks, score: full.score ?? summary.score } : full;
    else facts = summary;
  } else facts = summary;
  rugCache.set(mint, { at: now, facts });
  if (rugCache.size > 2000) for (const k of [...rugCache.keys()].slice(0, 500)) rugCache.delete(k);
  return facts;
}

// ---------------------------------------------------------------------------
// pump.fun (optional)
// ---------------------------------------------------------------------------
let pumpfunWarned = false;

/** Mints from a pump.fun coins payload (array of {mint,…}). Pure. */
export function parsePumpfunCoins(raw: unknown): string[] {
  const rows = Array.isArray(raw) ? raw : isRec(raw) && Array.isArray(raw.coins) ? raw.coins : [];
  const out: string[] = [];
  for (const c of rows) {
    const mint = isRec(c) ? str(c.mint) : undefined;
    if (mint && isMint(mint) && !out.includes(mint)) out.push(mint);
  }
  return out;
}

/** Newest pump.fun coins; [] when the frontend API is WAF-blocked or has changed shape (logged once at debug). */
export async function discoverPumpfunMints(limit = 50, opts: DexClientOptions = {}): Promise<string[]> {
  const log = opts.log ?? noop;
  try {
    const res = await webFetch(`${PUMPFUN}/coins?sort=created_timestamp&order=DESC&limit=${Math.min(50, Math.max(1, limit))}`, { signal: opts.signal, timeoutMs: 10_000, headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const mints = parsePumpfunCoins(JSON.parse(res.text));
    if (!mints.length) throw new Error("no mints in payload (shape changed?)");
    return mints;
  } catch (e) {
    if (!pumpfunWarned) {
      pumpfunWarned = true;
      log("debug", `pump.fun frontend API unavailable, continuing without it: ${(e as Error).message}`);
    }
    return [];
  }
}

/** Test hook. */
export function resetPumpfunWarning(): void {
  pumpfunWarned = false;
}
