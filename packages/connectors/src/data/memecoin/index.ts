// memecoin connector — READ-ONLY Solana memecoin research + a paper portfolio.
//
// Hard constraints (by design, not configuration): no wallet, no private keys, no
// transaction signing, no exchange or pump.fun accounts, no real money. Every
// network call is an unauthenticated GET to a public API. The "paper" tools only
// edit JSON rows in our own settings store.
//
// Research only — red-flag score, not a buy signal. No trading.
import { z } from "zod/v4";
import type { Connector, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { errorResult, fmtNum, textResult } from "../../_util/web-fetch";
import { formatAlertText, formatFlags, formatToken, looksPumpfun, parseMintInput, scoreTag, tokenLinks } from "./format";
import { scoreToken } from "./scoring";
import { discoverDexMints, discoverPumpfunMints, fetchDexTokens, fetchRugFacts, isMint, resolveDexPair } from "./sources";
import {
  alertCandidates,
  applyBuy,
  applySell,
  getLastScanAt,
  PaperError,
  rankTokens,
  readAlerts,
  readPaperSettings,
  readPositions,
  readSettings,
  readTokens,
  setLastScanAt,
  summarisePortfolio,
  upsertTokens,
  writeAlerts,
  writePositions,
  writeTokens,
  type PortfolioSummary,
  type SettingsCtx,
} from "./store";
import { RESEARCH_ONLY_LINE, type PaperPosition, type StoredToken, type TokenFacts } from "./types";

export * from "./types";
export * from "./scoring";
export * from "./format";
export * from "./store";
export { parseDexDiscovery, parseDexPairs, pairToFacts, parseRugSummary, parseRugReport, parsePumpfunCoins, clearRugCache, resetPumpfunWarning, isMint, MINT_RE, RateLimiter, BURN_ADDRESSES } from "./sources";

export const MAX_SCAN = 30;
const SCORE_CONCURRENCY = 3;
/** Stored tokens older than this are re-scored when a scan has spare slots. */
const REFRESH_AFTER_MS = 10 * 60_000;

type Ctx = Pick<ToolContext, "getSetting" | "setSetting" | "log" | "signal">;
const logOf = (ctx: Ctx) => (level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => ctx.log(level, `memecoin: ${msg}`, extra);

/** Build the persisted row from facts + score. Pure. */
export function toStoredToken(facts: TokenFacts, now: number, firstSeenAt = now): StoredToken {
  const { redFlagScore, flags } = scoreToken(facts, now);
  const d = facts.dex;
  const pumpfun = facts.pumpfun ?? looksPumpfun(facts.mint, facts.source);
  return {
    mint: facts.mint,
    symbol: facts.symbol ?? d?.symbol ?? "",
    name: facts.name ?? d?.name ?? "",
    firstSeenAt,
    lastScoredAt: now,
    redFlagScore,
    flags,
    priceUsd: d?.priceUsd ?? null,
    liquidityUsd: d?.liquidityUsd ?? facts.rug?.totalMarketLiquidity ?? null,
    volumeH24: d?.volumeH24 ?? null,
    buysH1: d?.buysH1 ?? null,
    sellsH1: d?.sellsH1 ?? null,
    pairCreatedAt: d?.pairCreatedAt ?? null,
    fdv: d?.fdv ?? null,
    rugScore: facts.rug?.score ?? null,
    source: facts.source ?? "manual",
    pumpfun,
    links: tokenLinks(facts.mint, pumpfun),
  };
}

/** Fetch facts for a set of mints (DexScreener batched, RugCheck 3 at a time) and score them. */
export async function scoreMints(ctx: Ctx, mints: string[], sources: Map<string, string>, now = Date.now()): Promise<StoredToken[]> {
  const log = logOf(ctx);
  const unique = [...new Set(mints.filter(isMint))].slice(0, MAX_SCAN);
  if (!unique.length) return [];
  const dex = await fetchDexTokens(unique, { signal: ctx.signal, log });
  const existing = new Map(readTokens(ctx).map((t) => [t.mint, t]));
  const out: StoredToken[] = [];
  let i = 0;
  const worker = async () => {
    while (i < unique.length) {
      const mint = unique[i++]!;
      if (ctx.signal?.aborted) return;
      const rug = await fetchRugFacts(mint, { signal: ctx.signal, log, now });
      const source = sources.get(mint) ?? existing.get(mint)?.source ?? "manual";
      const facts: TokenFacts = { mint, dex: dex.get(mint) ?? null, rug, source, pumpfun: looksPumpfun(mint, source) };
      out.push(toStoredToken(facts, now, existing.get(mint)?.firstSeenAt));
    }
  };
  await Promise.all(Array.from({ length: Math.min(SCORE_CONCURRENCY, unique.length) }, worker));
  return out;
}

export interface ScanResult {
  scanned: number;
  added: number;
  discovered: number;
  lastScanAt: number;
  pumpfunAvailable: boolean;
  tokens: StoredToken[];
  top: StoredToken[];
}

/** Discover new Solana tokens, score up to `limit`, persist, and return the batch. Never throws. */
export async function runScan(ctx: Ctx, opts: { limit?: number; now?: number } = {}): Promise<ScanResult> {
  const log = logOf(ctx);
  const now = opts.now ?? Date.now();
  const limit = Math.min(MAX_SCAN, Math.max(1, opts.limit ?? MAX_SCAN));
  const { mints: dexMints, source } = await discoverDexMints({ signal: ctx.signal, log });
  const pump = await discoverPumpfunMints(50, { signal: ctx.signal, log });
  for (const m of pump) if (!source.has(m)) source.set(m, "pump.fun");
  const discovered = [...new Set([...dexMints, ...pump])];

  const stored = readTokens(ctx);
  const known = new Set(stored.map((t) => t.mint));
  const fresh = discovered.filter((m) => !known.has(m));
  // Fill spare slots by refreshing the stalest stored tokens (best scores first) so the table stays live.
  const stale = stored
    .filter((t) => now - t.lastScoredAt > REFRESH_AFTER_MS)
    .sort((a, b) => b.redFlagScore - a.redFlagScore || a.lastScoredAt - b.lastScoredAt)
    .map((t) => t.mint);
  const candidates = [...fresh, ...stale].slice(0, limit);
  const scored = await scoreMints(ctx, candidates, source, now);
  const merged = upsertTokens(readTokens(ctx), scored);
  writeTokens(ctx, merged.tokens);
  setLastScanAt(ctx, now);
  log("info", `scan: ${scored.length} scored (${merged.added} new) from ${discovered.length} discovered`, { pumpfun: pump.length > 0 });
  const top = [...scored].sort((a, b) => b.redFlagScore - a.redFlagScore).slice(0, 5);
  return { scanned: scored.length, added: merged.added, discovered: discovered.length, lastScanAt: now, pumpfunAvailable: pump.length > 0, tokens: scored, top };
}

/** Score a single mint or URL now and persist it. Returns an error string when the input is unusable. */
export async function scoreOne(ctx: Ctx, input: string, now = Date.now()): Promise<{ token: StoredToken } | { error: string }> {
  const log = logOf(ctx);
  const parsed = parseMintInput(input);
  if (parsed.kind === "invalid") return { error: `Cannot score "${input}": ${parsed.reason}.` };
  let mint = parsed.kind === "mint" ? parsed.mint : null;
  if (parsed.kind === "pair") {
    // A DexScreener URL may carry a pair address or a token mint; try the pair lookup first, then treat it as a mint.
    mint = (await resolveDexPair(parsed.pair, { signal: ctx.signal, log })) ?? parsed.pair;
  }
  if (!mint) return { error: "Could not resolve a Solana mint from that input." };
  const [token] = await scoreMints(ctx, [mint], new Map([[mint, "manual"]]), now);
  if (!token) return { error: "Scoring produced no result." };
  if (!token.symbol && !token.name && token.rugScore === null) return { error: `No DexScreener pair and no RugCheck data for ${mint}; it may not be a Solana token mint.` };
  writeTokens(ctx, upsertTokens(readTokens(ctx), [token]).tokens);
  return { token };
}

/** Current DexScreener prices for a set of mints (missing ⇒ absent). */
export async function markPrices(ctx: Ctx, mints: string[]): Promise<Map<string, number>> {
  const dex = await fetchDexTokens(mints, { signal: ctx.signal, log: logOf(ctx) });
  const out = new Map<string, number>();
  for (const [m, f] of dex) if (f.priceUsd !== undefined) out.set(m, f.priceUsd);
  return out;
}

export function getPortfolio(ctx: SettingsCtx, prices: Map<string, number>): PortfolioSummary {
  return summarisePortfolio(readPositions(ctx), readPaperSettings(ctx).startingBalanceUsd, prices);
}

export async function paperPortfolio(ctx: Ctx): Promise<PortfolioSummary> {
  const positions = readPositions(ctx);
  const openMints = [...new Set(positions.filter((p) => p.closedAt === null).map((p) => p.mint))];
  const prices = openMints.length ? await markPrices(ctx, openMints) : new Map<string, number>();
  return getPortfolio(ctx, prices);
}

const newId = () => `pp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export async function paperBuy(ctx: Ctx, order: { mint: string; usd: number }, now = Date.now()): Promise<{ position: PaperPosition; portfolio: PortfolioSummary } | { error: string }> {
  const parsed = parseMintInput(order.mint);
  if (parsed.kind !== "mint") return { error: parsed.kind === "invalid" ? `Invalid mint: ${parsed.reason}.` : "Paste the token mint, not a pair address." };
  const mint = parsed.mint;
  const dex = await fetchDexTokens([mint], { signal: ctx.signal, log: logOf(ctx) });
  const facts = dex.get(mint);
  if (!facts?.priceUsd) return { error: `No DexScreener price for ${mint}; cannot open a paper position.` };
  const stored = readTokens(ctx).find((t) => t.mint === mint);
  const symbol = facts.symbol ?? stored?.symbol ?? mint.slice(0, 6);
  try {
    const positions = applyBuy(readPositions(ctx), readPaperSettings(ctx).startingBalanceUsd, { mint, symbol, usd: order.usd, price: facts.priceUsd, now, id: newId() });
    writePositions(ctx, positions);
    const position = positions[positions.length - 1]!;
    return { position, portfolio: getPortfolio(ctx, new Map([[mint, facts.priceUsd]])) };
  } catch (e) {
    return { error: e instanceof PaperError ? e.message : (e as Error).message };
  }
}

export async function paperSell(ctx: Ctx, target: { positionId?: string; mint?: string }, pct = 100, now = Date.now()): Promise<{ closed: PaperPosition[]; portfolio: PortfolioSummary } | { error: string }> {
  const positions = readPositions(ctx);
  const hit = positions.find((p) => p.closedAt === null && ((target.positionId && p.id === target.positionId) || (!target.positionId && target.mint && p.mint === target.mint)));
  if (!hit) return { error: target.positionId ? `No open paper position ${target.positionId}.` : `No open paper position for ${target.mint ?? "that mint"}.` };
  const prices = await markPrices(ctx, [hit.mint]);
  const price = prices.get(hit.mint);
  if (!price) return { error: `No DexScreener price for ${hit.symbol || hit.mint}; cannot close.` };
  try {
    const res = applySell(positions, target.positionId ? { positionId: target.positionId } : { mint: hit.mint }, pct, price, now, newId);
    writePositions(ctx, res.positions);
    return { closed: res.closed, portfolio: getPortfolio(ctx, prices) };
  } catch (e) {
    return { error: e instanceof PaperError ? e.message : (e as Error).message };
  }
}

/** Alert candidates (score ≥ threshold, liquidity ≥ floor, not yet alerted); optionally mark them sent. */
export function alertCandidatesNow(ctx: SettingsCtx, opts: { threshold?: number; minLiquidityUsd?: number; mark?: boolean; now?: number } = {}): { tokens: StoredToken[]; text: string } {
  const settings = readSettings(ctx);
  const now = opts.now ?? Date.now();
  const tokens = alertCandidates(readTokens(ctx), readAlerts(ctx), { threshold: opts.threshold ?? settings.alertThreshold, minLiquidityUsd: opts.minLiquidityUsd ?? settings.minLiquidityUsd });
  if (opts.mark && tokens.length) writeAlerts(ctx, [...readAlerts(ctx), ...tokens.map((t) => ({ mint: t.mint, at: now, score: t.redFlagScore }))]);
  return { tokens, text: formatAlertText(tokens, now) };
}

// ---------------------------------------------------------------------------
// tools
// ---------------------------------------------------------------------------
const SCORE_SENTENCE = "The score counts verifiable facts only (0–10): a 10 means \"no red flag I can verify\", never a buy signal. Research only, no trading.";

const scanSchema = z.object({ limit: z.number().int().min(1).max(MAX_SCAN).default(MAX_SCAN).describe("Max tokens to score this scan (≤ 30).") });
const scoreSchema = z.object({ mint: z.string().min(3).max(300).describe("Solana mint address, or a DexScreener / pump.fun / Solscan / RugCheck URL.") });
const topSchema = z.object({
  minScore: z.number().int().min(0).max(10).default(0).describe("Only tokens with redFlagScore ≥ this."),
  maxAgeHours: z.number().min(0.1).max(24 * 365).optional().describe("Only pairs younger than this many hours."),
  limit: z.number().int().min(1).max(100).default(20),
});
const alertSchema = z.object({
  threshold: z.number().int().min(0).max(10).optional().describe("Score threshold (default: setting memecoin.settings.alertThreshold, 10)."),
  minLiquidityUsd: z.number().min(0).optional().describe("Liquidity floor in USD (default: setting, 10000)."),
  mark: z.boolean().default(false).describe("Record the returned tokens as alerted so they are not returned again."),
});
const buySchema = z.object({ mint: z.string().min(32).max(44).describe("Token mint."), usd: z.number().positive().max(1_000_000).describe("Virtual USD to spend.") });
const sellSchema = z.object({
  positionId: z.string().optional().describe("Paper position id (from paper_portfolio)."),
  mint: z.string().optional().describe("Or: close every open paper position for this mint."),
  pct: z.number().min(0.01).max(100).default(100).describe("Percent of the position to close (default 100)."),
});

function tokenText(t: StoredToken, now: number): string {
  return `${formatToken(t, now, true)}\n  RugCheck ${t.links.rugcheck}\n  Solscan ${t.links.solscan}${t.links.pumpfun ? `\n  pump.fun ${t.links.pumpfun}` : ""}\n${RESEARCH_ONLY_LINE}`;
}

const scanTool: Tool<z.infer<typeof scanSchema>> = {
  name: "memecoin_scan",
  description: `Discover new/boosted Solana tokens on DexScreener (and pump.fun when reachable), score up to 30 of them with the ten red-flag checks (mint/freeze authority, LP lock, holder concentration, creator, liquidity, age, organic txns, volume ratio, socials/danger risks) and store the results. Returns a summary and the scored list. ${SCORE_SENTENCE}`,
  inputSchema: scanSchema,
  risk: "read",
  async run(ctx, input): Promise<ToolResult> {
    const res = await runScan(ctx, { limit: input.limit });
    const now = res.lastScanAt;
    const lines = [...res.tokens].sort((a, b) => b.redFlagScore - a.redFlagScore).map((t, i) => `${i + 1}. ${formatToken(t, now)}`);
    const text = `Scanned ${res.scanned} tokens (${res.added} new, ${res.discovered} discovered${res.pumpfunAvailable ? "" : ", pump.fun unavailable"}). Top scores: ${res.top.map((t) => `${t.symbol || t.mint.slice(0, 6)} ${scoreTag(t.redFlagScore)}`).join(", ") || "none"}.\n${lines.join("\n")}\n${RESEARCH_ONLY_LINE}`;
    return textResult(text, `memecoin scan: ${res.scanned} scored, ${res.added} new`);
  },
};

const scoreTool: Tool<z.infer<typeof scoreSchema>> = {
  name: "memecoin_score",
  description: `Score one Solana token on demand (mint or DexScreener/pump.fun/Solscan URL): returns redFlagScore, the ten pass/fail/unknown flags with evidence, and DexScreener/RugCheck/Solscan links. ${SCORE_SENTENCE}`,
  inputSchema: scoreSchema,
  risk: "read",
  async run(ctx, input): Promise<ToolResult> {
    const now = Date.now();
    const res = await scoreOne(ctx, input.mint, now);
    if ("error" in res) return errorResult(res.error);
    return textResult(tokenText(res.token, now), `${res.token.symbol || res.token.mint.slice(0, 6)}: red-flag score ${scoreTag(res.token.redFlagScore)}`);
  },
};

const topTool: Tool<z.infer<typeof topSchema>> = {
  name: "memecoin_top",
  description: `Ranked list of previously scanned Solana tokens from the local store (filter by minScore, maxAgeHours, limit). ${SCORE_SENTENCE}`,
  inputSchema: topSchema,
  risk: "read",
  async run(ctx, input): Promise<ToolResult> {
    const now = Date.now();
    const rows = rankTokens(readTokens(ctx), { minScore: input.minScore, maxAgeHours: input.maxAgeHours, limit: input.limit, now });
    if (!rows.length) return textResult(`No stored tokens match (minScore ${input.minScore}${input.maxAgeHours ? `, ≤ ${input.maxAgeHours} h` : ""}). Run memecoin_scan first.`, "memecoin_top: 0 tokens");
    const last = getLastScanAt(ctx);
    return textResult(`${rows.length} token(s)${last ? ` · last scan ${new Date(last).toISOString()}` : ""}:\n${rows.map((t, i) => `${i + 1}. ${formatToken(t, now)}`).join("\n")}\n${RESEARCH_ONLY_LINE}`, `memecoin_top: ${rows.length} tokens`);
  },
};

const alertTool: Tool<z.infer<typeof alertSchema>> = {
  name: "memecoin_alert_candidates",
  description: `Stored tokens with redFlagScore ≥ threshold (default 10) and liquidity ≥ the floor that have NOT been alerted before. Output is Telegram-ready plain text (symbol, score, liquidity, age, DexScreener + RugCheck + Solscan links, research-only line); EMPTY when there is nothing new. Pass mark:true to record them as alerted (de-duplication). ${SCORE_SENTENCE}`,
  inputSchema: alertSchema,
  risk: "write",
  async run(ctx, input): Promise<ToolResult> {
    const { tokens, text } = alertCandidatesNow(ctx, { threshold: input.threshold, minLiquidityUsd: input.minLiquidityUsd, mark: input.mark });
    return { content: [{ type: "text", text }], summary: tokens.length ? `${tokens.length} alert candidate(s)${input.mark ? " marked" : ""}` : "no new alert candidates" };
  },
};

function portfolioText(p: PortfolioSummary): string {
  const money = (n: number) => `${n < 0 ? "-" : ""}$${fmtNum(Math.abs(n))}`;
  const open = p.open.length
    ? p.open.map((o) => `  ${o.id} ${o.symbol} qty ${fmtNum(o.qty)} @ $${o.entryPrice.toPrecision(4)} → ${o.markPrice === null ? "no price" : `$${o.markPrice.toPrecision(4)}`} · P&L ${o.pnlUsd === null ? "n/a" : `${money(o.pnlUsd)} (${o.pnlPct!.toFixed(1)}%)`}`).join("\n")
    : "  (none)";
  const closed = p.closed.slice(0, 10).map((c) => `  ${c.symbol} ${money(c.pnlUsd)} (${c.pnlPct.toFixed(1)}%) closed ${new Date(c.closedAt!).toISOString().slice(0, 16)}`).join("\n");
  return [
    `Paper portfolio (virtual USD, no real funds): equity ${money(p.equityUsd)} vs start ${money(p.startingBalanceUsd)} → ${money(p.totalPnlUsd)} (${p.totalPnlPct.toFixed(1)}%)`,
    `Cash ${money(p.cashUsd)} · open value ${money(p.openValueUsd)} · realised ${money(p.realisedPnlUsd)} · unrealised ${money(p.unrealisedPnlUsd)} · win rate ${p.winRate === null ? "n/a" : `${p.winRate.toFixed(0)}% (${p.wins}W/${p.losses}L)`}`,
    `Open positions:\n${open}`,
    closed ? `Recent closed:\n${closed}` : "",
    RESEARCH_ONLY_LINE,
  ]
    .filter(Boolean)
    .join("\n");
}

const buyTool: Tool<z.infer<typeof buySchema>> = {
  name: "paper_buy",
  description: "Open a PAPER position (virtual USD in the local store at the current DexScreener price). No real funds, wallet or exchange are involved — ever. Fails when the virtual cash is insufficient or the token has no price.",
  inputSchema: buySchema,
  risk: "write",
  async run(ctx, input): Promise<ToolResult> {
    const res = await paperBuy(ctx, input);
    if ("error" in res) return errorResult(res.error);
    return textResult(`Paper buy recorded: ${res.position.id} ${res.position.symbol} qty ${fmtNum(res.position.qty)} @ $${res.position.entryPrice.toPrecision(4)} for $${input.usd}.\n${portfolioText(res.portfolio)}`, `paper buy ${res.position.symbol} $${input.usd}`);
  },
};

const sellTool: Tool<z.infer<typeof sellSchema>> = {
  name: "paper_sell",
  description: "Close all or part (pct) of a PAPER position by positionId or mint at the current DexScreener price. Only edits the local paper store; no real funds.",
  inputSchema: sellSchema,
  risk: "write",
  async run(ctx, input): Promise<ToolResult> {
    if (!input.positionId && !input.mint) return errorResult("Give positionId or mint.");
    const res = await paperSell(ctx, { positionId: input.positionId, mint: input.mint }, input.pct);
    if ("error" in res) return errorResult(res.error);
    const pnl = res.closed.reduce((s, c) => s + (c.exitPrice! - c.entryPrice) * c.qty, 0);
    return textResult(`Paper sell recorded (${input.pct}% of ${res.closed.length} lot(s)) · realised ${pnl < 0 ? "-" : ""}$${fmtNum(Math.abs(pnl))}.\n${portfolioText(res.portfolio)}`, `paper sell ${res.closed[0]?.symbol ?? ""} ${input.pct}%`);
  },
};

const portfolioTool: Tool<z.infer<typeof z.ZodObject<Record<string, never>>>> = {
  name: "paper_portfolio",
  description: "The PAPER portfolio marked to current DexScreener prices: cash, open positions with unrealised P&L, closed history with realised P&L, win rate and total versus the virtual starting balance (default $1000). No real funds.",
  inputSchema: z.object({}),
  risk: "read",
  async run(ctx): Promise<ToolResult> {
    const p = await paperPortfolio(ctx);
    return textResult(portfolioText(p), `paper equity $${fmtNum(p.equityUsd)} (${p.totalPnlPct.toFixed(1)}%)`);
  },
};

export const memecoinConnector: Connector = {
  id: "memecoin",
  name: "Memecoin research",
  category: "data",
  description: "Read-only Solana memecoin red-flag scoring (DexScreener + RugCheck, no keys) with a paper portfolio. Research only — no wallet, no trading.",
  icon: "search",
  requirements: [],
  status() {
    return { state: "ready" as const, detail: "No setup needed (public APIs, read-only). Research only — no trading." };
  },
  tools(): Tool[] {
    return [scanTool, scoreTool, topTool, alertTool, buyTool, sellTool, portfolioTool];
  },
  async selfTest() {
    const t0 = Date.now();
    const { mints } = await discoverDexMints({});
    return { ok: mints.length > 0, detail: mints.length ? `DexScreener ok: ${mints.length} Solana tokens discovered` : "DexScreener returned no Solana tokens", durationMs: Date.now() - t0 };
  },
  guidance: `${RESEARCH_ONLY_LINE} The redFlagScore counts verifiable facts; a 10 means "no red flag I can verify", not that the token is safe or will go up. Never suggest buying, never ask for a wallet; the owner is a minor. The paper tools are a learning exercise with virtual USD.`,
};
