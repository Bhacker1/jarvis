// memecoin connector — persistence (settings store: `memecoin.*` keys) and the
// paper-portfolio maths. The paper account is virtual USD in our own store;
// nothing here touches a wallet, a key or an exchange.
import type { ToolContext } from "@jarvis/core";
import type { AlertRecord, MemecoinSettings, PaperPosition, PaperSettings, StoredToken } from "./types";

export const KEYS = {
  tokens: "memecoin.tokens",
  alerts: "memecoin.alerts",
  positions: "memecoin.paper.positions",
  paperSettings: "memecoin.paper.settings",
  settings: "memecoin.settings",
  lastScanAt: "memecoin.lastScanAt",
} as const;

/** Keep the store bounded (lowest score / oldest first are pruned). */
export const MAX_TOKENS = 400;
export const MAX_ALERTS = 1000;
export const DEFAULT_PAPER_BALANCE_USD = 1000;
export const DEFAULT_SETTINGS: MemecoinSettings = { alertThreshold: 10, minLiquidityUsd: 10_000 };

export type SettingsCtx = Pick<ToolContext, "getSetting" | "setSetting">;

function readArray<T>(ctx: SettingsCtx, key: string, guard: (v: unknown) => v is T): T[] {
  const raw = ctx.getSetting<unknown>(key, []);
  return Array.isArray(raw) ? raw.filter(guard) : [];
}
const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isToken = (v: unknown): v is StoredToken => isRec(v) && typeof v.mint === "string" && typeof v.redFlagScore === "number" && Array.isArray(v.flags);
const isAlert = (v: unknown): v is AlertRecord => isRec(v) && typeof v.mint === "string" && typeof v.at === "number";
const isPosition = (v: unknown): v is PaperPosition => isRec(v) && typeof v.id === "string" && typeof v.mint === "string" && typeof v.qty === "number";

// --- tokens ---------------------------------------------------------------
export function readTokens(ctx: SettingsCtx): StoredToken[] {
  return readArray(ctx, KEYS.tokens, isToken);
}
export function writeTokens(ctx: SettingsCtx, tokens: StoredToken[]): void {
  ctx.setSetting(KEYS.tokens, pruneTokens(tokens));
}
/** Pure: cap the list, dropping low-score, stale rows first. */
export function pruneTokens(tokens: StoredToken[], max = MAX_TOKENS): StoredToken[] {
  if (tokens.length <= max) return tokens;
  return [...tokens].sort((a, b) => b.redFlagScore - a.redFlagScore || b.lastScoredAt - a.lastScoredAt).slice(0, max);
}
/** Pure: merge freshly scored rows into the stored list (firstSeenAt preserved). */
export function upsertTokens(existing: StoredToken[], fresh: StoredToken[]): { tokens: StoredToken[]; added: number } {
  const byMint = new Map(existing.map((t) => [t.mint, t]));
  let added = 0;
  for (const t of fresh) {
    const prev = byMint.get(t.mint);
    if (!prev) added++;
    byMint.set(t.mint, { ...t, firstSeenAt: prev?.firstSeenAt ?? t.firstSeenAt });
  }
  return { tokens: [...byMint.values()], added };
}
export function getLastScanAt(ctx: SettingsCtx): number | null {
  const v = ctx.getSetting<unknown>(KEYS.lastScanAt, null);
  return typeof v === "number" ? v : null;
}
export function setLastScanAt(ctx: SettingsCtx, at: number): void {
  ctx.setSetting(KEYS.lastScanAt, at);
}

/** Pure: ranked view. */
export function rankTokens(tokens: StoredToken[], opts: { minScore?: number; maxAgeHours?: number; limit?: number; now?: number } = {}): StoredToken[] {
  const now = opts.now ?? Date.now();
  const minScore = opts.minScore ?? 0;
  const maxAgeMs = opts.maxAgeHours !== undefined ? opts.maxAgeHours * 3_600_000 : undefined;
  return tokens
    .filter((t) => t.redFlagScore >= minScore)
    .filter((t) => maxAgeMs === undefined || (t.pairCreatedAt !== null && now - t.pairCreatedAt <= maxAgeMs))
    .sort((a, b) => b.redFlagScore - a.redFlagScore || (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0) || b.lastScoredAt - a.lastScoredAt)
    .slice(0, opts.limit ?? 50);
}

// --- alerts ----------------------------------------------------------------
export function readAlerts(ctx: SettingsCtx): AlertRecord[] {
  return readArray(ctx, KEYS.alerts, isAlert);
}
export function writeAlerts(ctx: SettingsCtx, alerts: AlertRecord[]): void {
  ctx.setSetting(KEYS.alerts, alerts.slice(-MAX_ALERTS));
}
/** Pure: tokens at/above threshold and liquidity floor that have not been alerted yet (one alert per mint, ever). */
export function alertCandidates(tokens: StoredToken[], alerts: AlertRecord[], opts: { threshold: number; minLiquidityUsd: number }): StoredToken[] {
  const sent = new Set(alerts.map((a) => a.mint));
  return tokens.filter((t) => t.redFlagScore >= opts.threshold && (t.liquidityUsd ?? 0) >= opts.minLiquidityUsd && !sent.has(t.mint)).sort((a, b) => b.redFlagScore - a.redFlagScore || (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0));
}

// --- settings --------------------------------------------------------------
export function readSettings(ctx: SettingsCtx): MemecoinSettings {
  const raw = ctx.getSetting<unknown>(KEYS.settings, {});
  const r = isRec(raw) ? raw : {};
  return {
    alertThreshold: clampInt(r.alertThreshold, 0, 10, DEFAULT_SETTINGS.alertThreshold),
    minLiquidityUsd: typeof r.minLiquidityUsd === "number" && r.minLiquidityUsd >= 0 ? r.minLiquidityUsd : DEFAULT_SETTINGS.minLiquidityUsd,
  };
}
export function writeSettings(ctx: SettingsCtx, s: MemecoinSettings): void {
  ctx.setSetting(KEYS.settings, s);
}
function clampInt(v: unknown, min: number, max: number, def: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : def;
}

// --- paper portfolio ---------------------------------------------------------
export function readPaperSettings(ctx: SettingsCtx): PaperSettings {
  const raw = ctx.getSetting<unknown>(KEYS.paperSettings, {});
  const bal = isRec(raw) ? raw.startingBalanceUsd : undefined;
  return { startingBalanceUsd: typeof bal === "number" && bal > 0 ? bal : DEFAULT_PAPER_BALANCE_USD };
}
export function writePaperSettings(ctx: SettingsCtx, s: PaperSettings): void {
  ctx.setSetting(KEYS.paperSettings, s);
}
export function readPositions(ctx: SettingsCtx): PaperPosition[] {
  return readArray(ctx, KEYS.positions, isPosition);
}
export function writePositions(ctx: SettingsCtx, p: PaperPosition[]): void {
  ctx.setSetting(KEYS.positions, p);
}

export interface PortfolioSummary {
  startingBalanceUsd: number;
  cashUsd: number;
  openValueUsd: number;
  equityUsd: number;
  realisedPnlUsd: number;
  unrealisedPnlUsd: number;
  totalPnlUsd: number;
  totalPnlPct: number;
  wins: number;
  losses: number;
  winRate: number | null;
  open: (PaperPosition & { markPrice: number | null; valueUsd: number | null; pnlUsd: number | null; pnlPct: number | null })[];
  closed: (PaperPosition & { pnlUsd: number; pnlPct: number })[];
}

/** Pure: realised P&L of a closed lot. */
export function realised(p: PaperPosition): number {
  return p.exitPrice === null ? 0 : (p.exitPrice - p.entryPrice) * p.qty;
}

/** Pure: cash = starting balance − cost of every lot ever opened + proceeds of every lot closed. */
export function cashBalance(positions: PaperPosition[], startingBalanceUsd: number): number {
  let cash = startingBalanceUsd;
  for (const p of positions) {
    cash -= p.costUsd;
    if (p.closedAt !== null && p.exitPrice !== null) cash += p.exitPrice * p.qty;
  }
  return cash;
}

/** Pure: mark everything to the given prices (mint → USD). */
export function summarisePortfolio(positions: PaperPosition[], startingBalanceUsd: number, prices: Map<string, number>): PortfolioSummary {
  const openRows = positions.filter((p) => p.closedAt === null);
  const closedRows = positions.filter((p) => p.closedAt !== null);
  const open = openRows.map((p) => {
    const mark = prices.get(p.mint) ?? null;
    const valueUsd = mark === null ? null : mark * p.qty;
    const pnlUsd = valueUsd === null ? null : valueUsd - p.costUsd;
    return { ...p, markPrice: mark, valueUsd, pnlUsd, pnlPct: pnlUsd === null || p.costUsd === 0 ? null : (pnlUsd / p.costUsd) * 100 };
  });
  const closed = closedRows
    .map((p) => {
      const pnlUsd = realised(p);
      return { ...p, pnlUsd, pnlPct: p.costUsd === 0 ? 0 : (pnlUsd / p.costUsd) * 100 };
    })
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
  const cashUsd = cashBalance(positions, startingBalanceUsd);
  const openValueUsd = open.reduce((s, p) => s + (p.valueUsd ?? p.costUsd), 0);
  const realisedPnlUsd = closed.reduce((s, p) => s + p.pnlUsd, 0);
  const unrealisedPnlUsd = open.reduce((s, p) => s + (p.pnlUsd ?? 0), 0);
  const equityUsd = cashUsd + openValueUsd;
  const wins = closed.filter((p) => p.pnlUsd > 0).length;
  const losses = closed.filter((p) => p.pnlUsd <= 0).length;
  return {
    startingBalanceUsd,
    cashUsd,
    openValueUsd,
    equityUsd,
    realisedPnlUsd,
    unrealisedPnlUsd,
    totalPnlUsd: equityUsd - startingBalanceUsd,
    totalPnlPct: startingBalanceUsd ? ((equityUsd - startingBalanceUsd) / startingBalanceUsd) * 100 : 0,
    wins,
    losses,
    winRate: closed.length ? (wins / closed.length) * 100 : null,
    open,
    closed,
  };
}

export class PaperError extends Error {}

/** Pure: open a lot. Rejects when the virtual cash is insufficient. */
export function applyBuy(positions: PaperPosition[], startingBalanceUsd: number, order: { mint: string; symbol: string; usd: number; price: number; now: number; id: string }): PaperPosition[] {
  if (!(order.usd > 0)) throw new PaperError("usd must be positive");
  if (!(order.price > 0)) throw new PaperError("no price available for this token");
  const cash = cashBalance(positions, startingBalanceUsd);
  if (order.usd > cash + 1e-9) throw new PaperError(`insufficient paper cash: $${cash.toFixed(2)} available`);
  const lot: PaperPosition = { id: order.id, mint: order.mint, symbol: order.symbol, qty: order.usd / order.price, entryPrice: order.price, entryAt: order.now, costUsd: order.usd, closedAt: null, exitPrice: null };
  return [...positions, lot];
}

/**
 * Pure: close `pct` percent of an open lot (by position id, or every open lot for a
 * mint). A partial sell splits the lot: the sold part becomes a closed record, the
 * remainder stays open with the same entry.
 */
export function applySell(positions: PaperPosition[], target: { positionId?: string; mint?: string }, pct: number, price: number, now: number, newId: () => string): { positions: PaperPosition[]; closed: PaperPosition[] } {
  if (!(pct > 0 && pct <= 100)) throw new PaperError("pct must be in (0, 100]");
  if (!(price > 0)) throw new PaperError("no price available for this token");
  const hits = positions.filter((p) => p.closedAt === null && ((target.positionId && p.id === target.positionId) || (!target.positionId && target.mint && p.mint === target.mint)));
  if (!hits.length) throw new PaperError(target.positionId ? `no open paper position ${target.positionId}` : `no open paper position for ${target.mint ?? "?"}`);
  const closed: PaperPosition[] = [];
  const out: PaperPosition[] = [];
  for (const p of positions) {
    if (!hits.includes(p)) {
      out.push(p);
      continue;
    }
    const frac = pct / 100;
    if (frac >= 0.999999) {
      const c = { ...p, closedAt: now, exitPrice: price };
      closed.push(c);
      out.push(c);
      continue;
    }
    const soldQty = p.qty * frac;
    const soldCost = p.costUsd * frac;
    const c: PaperPosition = { ...p, id: newId(), qty: soldQty, costUsd: soldCost, closedAt: now, exitPrice: price };
    closed.push(c);
    out.push({ ...p, qty: p.qty - soldQty, costUsd: p.costUsd - soldCost });
    out.push(c);
  }
  return { positions: out, closed };
}
