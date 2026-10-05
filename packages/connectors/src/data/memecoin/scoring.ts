// memecoin connector — the red-flag score. Pure, no I/O.
//
// Ten checks, each a VERIFIABLE FACT from DexScreener/RugCheck. A check is
// "pass", "fail" or "unknown" (source did not return the field). Unknown counts
// as a fail. redFlagScore = number of passes (0–10). A 10 means "no red flag I
// can verify" — it is NOT a buy signal and nothing here trades.
import type { DexFacts, Flag, FlagStatus, RugFacts, ScoreResult, TokenFacts } from "./types";
import { BURN_ADDRESSES } from "./sources";

export const CHECKS = [
  { check: "mint_authority_revoked", label: "Mint authority revoked" },
  { check: "freeze_authority_revoked", label: "Freeze authority revoked" },
  { check: "lp_locked_or_burned", label: "LP locked ≥ 90% or burned" },
  { check: "top10_holders", label: "Top-10 holders ≤ 30% (excl. pools/burn)" },
  { check: "creator_holdings", label: "Creator ≤ 5% and no prior flagged tokens" },
  { check: "liquidity", label: "Liquidity ≥ $10,000" },
  { check: "age", label: "Pair age ≥ 30 min on DexScreener" },
  { check: "organic_txns", label: "1h buys/sells 0.4–2.5 with ≥ 20 txns" },
  { check: "volume_to_liquidity", label: "24h volume / liquidity 0.2–20" },
  { check: "socials_no_danger", label: "Has social/website and no danger risk" },
] as const;
export type CheckId = (typeof CHECKS)[number]["check"];

export const MIN_LIQUIDITY_USD = 10_000;
export const MIN_AGE_MS = 30 * 60_000;
export const MIN_LP_LOCKED_PCT = 90;
export const MAX_TOP10_PCT = 30;
export const MAX_CREATOR_PCT = 5;
export const MIN_H1_TXNS = 20;
export const BUY_SELL_RATIO = { min: 0.4, max: 2.5 };
export const VOL_LIQ_RATIO = { min: 0.2, max: 20 };

const flag = (check: CheckId, status: FlagStatus, detail: string): Flag => ({ check, label: CHECKS.find((c) => c.check === check)!.label, status, detail });
const pct = (n: number) => `${n.toFixed(1)}%`;
const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const short = (a: string) => (a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);

/** Case-insensitive match of a RugCheck risk name. */
function hasRisk(rug: RugFacts | null, re: RegExp): string | null {
  const r = rug?.risks.find((x) => re.test(x.name));
  return r ? r.name : null;
}

// 1. Mint authority revoked: the full report says `mintAuthority: null`.
export function checkMintAuthority(rug: RugFacts | null): Flag {
  const risk = hasRisk(rug, /mint authority/i);
  if (risk) return flag("mint_authority_revoked", "fail", `RugCheck risk: ${risk}`);
  if (!rug?.fullReport || rug.mintAuthority === undefined) return flag("mint_authority_revoked", "unknown", "RugCheck full report unavailable");
  return rug.mintAuthority === null ? flag("mint_authority_revoked", "pass", "mintAuthority is null") : flag("mint_authority_revoked", "fail", `mint authority still ${short(rug.mintAuthority)}`);
}

// 2. Freeze authority revoked: `freezeAuthority: null`.
export function checkFreezeAuthority(rug: RugFacts | null): Flag {
  const risk = hasRisk(rug, /freeze authority/i);
  if (risk) return flag("freeze_authority_revoked", "fail", `RugCheck risk: ${risk}`);
  if (!rug?.fullReport || rug.freezeAuthority === undefined) return flag("freeze_authority_revoked", "unknown", "RugCheck full report unavailable");
  return rug.freezeAuthority === null ? flag("freeze_authority_revoked", "pass", "freezeAuthority is null") : flag("freeze_authority_revoked", "fail", `freeze authority still ${short(rug.freezeAuthority)}`);
}

// 3. LP locked ≥ 90% or burned (worst pool counts).
export function checkLp(rug: RugFacts | null): Flag {
  if (rug?.lpBurned) return flag("lp_locked_or_burned", "pass", "LP tokens burned");
  if (rug?.lpLockedPct === undefined) {
    const risk = hasRisk(rug, /lp unlocked|liquidity.*unlock/i);
    return risk ? flag("lp_locked_or_burned", "fail", `RugCheck risk: ${risk}`) : flag("lp_locked_or_burned", "unknown", "LP lock data unavailable");
  }
  return rug.lpLockedPct >= MIN_LP_LOCKED_PCT ? flag("lp_locked_or_burned", "pass", `LP locked ${pct(rug.lpLockedPct)}`) : flag("lp_locked_or_burned", "fail", `LP locked only ${pct(rug.lpLockedPct)}`);
}

/** True when a holder row is a pool, locker-labelled AMM or burn address (excluded from concentration). */
export function isPoolOrBurnHolder(h: { address: string; owner?: string }, rug: RugFacts): boolean {
  if (BURN_ADDRESSES.has(h.address) || (h.owner && BURN_ADDRESSES.has(h.owner))) return true;
  if (rug.marketAddresses?.some((m) => m === h.owner || m === h.address)) return true;
  const known = rug.knownAccounts ?? {};
  for (const key of [h.address, h.owner]) {
    const k = key ? known[key] : undefined;
    if (k && /amm|pool|lp|burn|liquidity/i.test(`${k.type ?? ""} ${k.name ?? ""}`)) return true;
  }
  return false;
}

// 4. Top-10 holders (excluding pools / burn) ≤ 30%.
export function checkTop10(rug: RugFacts | null): Flag {
  if (!rug?.topHolders) {
    const risk = hasRisk(rug, /top 10|holder.*ownership|holder concentration/i);
    return risk ? flag("top10_holders", "fail", `RugCheck risk: ${risk}`) : flag("top10_holders", "unknown", "holder list unavailable");
  }
  const real = rug.topHolders.filter((h) => !isPoolOrBurnHolder(h, rug)).sort((a, b) => b.pct - a.pct).slice(0, 10);
  const sum = real.reduce((s, h) => s + h.pct, 0);
  const excluded = rug.topHolders.length - rug.topHolders.filter((h) => !isPoolOrBurnHolder(h, rug)).length;
  const detail = `top ${real.length} hold ${pct(sum)}${excluded ? ` (${excluded} pool/burn row${excluded > 1 ? "s" : ""} excluded)` : ""}`;
  return sum <= MAX_TOP10_PCT ? flag("top10_holders", "pass", detail) : flag("top10_holders", "fail", detail);
}

// 5. Creator ≤ 5% and no "creator history of rugged tokens" risk.
export function checkCreator(rug: RugFacts | null): Flag {
  const risk = hasRisk(rug, /creator.*(rug|history)|rugged/i);
  if (risk) return flag("creator_holdings", "fail", `RugCheck risk: ${risk}`);
  if (!rug?.fullReport) return flag("creator_holdings", "unknown", "RugCheck full report unavailable");
  if (rug.creator === null) return flag("creator_holdings", "pass", "creator unknown to RugCheck; no flagged history");
  if (rug.creatorPct === undefined) return flag("creator_holdings", "unknown", "creator balance unavailable");
  const prior = rug.creatorTokenCount ? `; ${rug.creatorTokenCount} other token${rug.creatorTokenCount > 1 ? "s" : ""} by creator, none flagged` : "";
  return rug.creatorPct <= MAX_CREATOR_PCT ? flag("creator_holdings", "pass", `creator holds ≤ ${pct(rug.creatorPct)}${prior}`) : flag("creator_holdings", "fail", `creator holds ${pct(rug.creatorPct)}`);
}

// 6. Liquidity ≥ $10,000 (DexScreener, falling back to RugCheck's market liquidity).
export function checkLiquidity(dex: DexFacts | null, rug: RugFacts | null): Flag {
  const liq = dex?.liquidityUsd ?? rug?.totalMarketLiquidity;
  if (liq === undefined) return flag("liquidity", "unknown", "liquidity unavailable");
  return liq >= MIN_LIQUIDITY_USD ? flag("liquidity", "pass", `liquidity ${usd(liq)}`) : flag("liquidity", "fail", `liquidity ${usd(liq)} < ${usd(MIN_LIQUIDITY_USD)}`);
}

// 7. Pair exists on DexScreener and is ≥ 30 minutes old.
export function checkAge(dex: DexFacts | null, now: number): Flag {
  if (!dex) return flag("age", "fail", "no DexScreener pair");
  if (dex.pairCreatedAt === undefined) return flag("age", "unknown", "pairCreatedAt missing");
  const ageMin = Math.floor((now - dex.pairCreatedAt) / 60_000);
  return now - dex.pairCreatedAt >= MIN_AGE_MS ? flag("age", "pass", `pair age ${formatAge(now - dex.pairCreatedAt)}`) : flag("age", "fail", `pair only ${ageMin} min old`);
}

// 8. 1h buys/sells between 0.4 and 2.5 with ≥ 20 transactions.
export function checkOrganic(dex: DexFacts | null): Flag {
  if (!dex || dex.buysH1 === undefined || dex.sellsH1 === undefined) return flag("organic_txns", "unknown", "1h transaction counts unavailable");
  const total = dex.buysH1 + dex.sellsH1;
  if (total < MIN_H1_TXNS) return flag("organic_txns", "fail", `only ${total} txns in 1h (${dex.buysH1}b/${dex.sellsH1}s)`);
  if (dex.sellsH1 === 0) return flag("organic_txns", "fail", `${dex.buysH1} buys, 0 sells in 1h (one-sided)`);
  const ratio = dex.buysH1 / dex.sellsH1;
  const detail = `${dex.buysH1}b/${dex.sellsH1}s, ratio ${ratio.toFixed(2)}`;
  return ratio >= BUY_SELL_RATIO.min && ratio <= BUY_SELL_RATIO.max ? flag("organic_txns", "pass", detail) : flag("organic_txns", "fail", detail);
}

// 9. 24h volume / liquidity between 0.2 and 20.
export function checkVolume(dex: DexFacts | null): Flag {
  if (!dex || dex.volumeH24 === undefined || dex.liquidityUsd === undefined) return flag("volume_to_liquidity", "unknown", "volume or liquidity unavailable");
  if (dex.liquidityUsd <= 0) return flag("volume_to_liquidity", "fail", "liquidity is zero");
  const ratio = dex.volumeH24 / dex.liquidityUsd;
  const detail = `24h vol ${usd(dex.volumeH24)} / liq ${usd(dex.liquidityUsd)} = ${ratio.toFixed(2)}`;
  return ratio >= VOL_LIQ_RATIO.min && ratio <= VOL_LIQ_RATIO.max ? flag("volume_to_liquidity", "pass", detail) : flag("volume_to_liquidity", "fail", detail);
}

// 10. At least one social or website AND no danger-level RugCheck risk.
export function checkSocials(dex: DexFacts | null, rug: RugFacts | null): Flag {
  if (!dex) return flag("socials_no_danger", "unknown", "no DexScreener pair");
  const links = dex.websites.length + dex.socials.length;
  if (!links) return flag("socials_no_danger", "fail", "no website or social listed");
  if (!rug) return flag("socials_no_danger", "unknown", `${links} link(s); RugCheck risks unavailable`);
  const danger = rug.risks.filter((r) => r.level === "danger");
  if (danger.length) return flag("socials_no_danger", "fail", `danger risk: ${danger.map((d) => d.name).join(", ")}`);
  return flag("socials_no_danger", "pass", `${links} link(s), no danger-level risk`);
}

/** Run all ten checks. `now` is injectable for tests. */
export function scoreToken(t: TokenFacts, now: number = Date.now()): ScoreResult {
  const flags: Flag[] = [
    checkMintAuthority(t.rug),
    checkFreezeAuthority(t.rug),
    checkLp(t.rug),
    checkTop10(t.rug),
    checkCreator(t.rug),
    checkLiquidity(t.dex, t.rug),
    checkAge(t.dex, now),
    checkOrganic(t.dex),
    checkVolume(t.dex),
    checkSocials(t.dex, t.rug),
  ];
  return { redFlagScore: flags.filter((f) => f.status === "pass").length, flags };
}

export function formatAge(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "n/a";
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min`;
  return `${Math.floor(h / 24)} d`;
}
