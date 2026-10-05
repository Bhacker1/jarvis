// memecoin connector — shared types. Research only: nothing here can move money.
//
// Every number is a fact read from a public API (DexScreener, RugCheck). Fields
// that a source did not return are left `undefined` so the scorer can mark the
// check "unknown" (which counts as a fail, never as a pass).

export type FlagStatus = "pass" | "fail" | "unknown";

export interface Flag {
  /** Stable check id, e.g. "mint_authority_revoked". */
  check: string;
  /** Human label shown in the UI. */
  label: string;
  status: FlagStatus;
  /** One line: the evidence (numbers, addresses) or why it is unknown. */
  detail: string;
}

/** Normalised DexScreener pair facts for a token (its most liquid Solana pair). */
export interface DexFacts {
  pairAddress?: string;
  dexId?: string;
  url?: string;
  symbol?: string;
  name?: string;
  priceUsd?: number;
  liquidityUsd?: number;
  volumeH24?: number;
  volumeH1?: number;
  buysH1?: number;
  sellsH1?: number;
  pairCreatedAt?: number;
  fdv?: number;
  websites: string[];
  socials: string[];
}

export interface RugRisk {
  name: string;
  level: string;
  description: string;
}

/** Facts from RugCheck's summary and (when it answers) full report. */
export interface RugFacts {
  score?: number;
  risks: RugRisk[];
  /** `null` = revoked, string = still set, undefined = unknown. */
  mintAuthority?: string | null;
  freezeAuthority?: string | null;
  /** Percent of LP locked or burned (0–100). */
  lpLockedPct?: number;
  lpBurned?: boolean;
  topHolders?: { address: string; owner?: string; pct: number; insider?: boolean }[];
  /** Accounts RugCheck labels (AMM pools, lockers, creator…). Used to exclude pool/burn holders. */
  knownAccounts?: Record<string, { name?: string; type?: string }>;
  /** Pool (market) addresses so pool-owned holder rows can be excluded from concentration. */
  marketAddresses?: string[];
  creator?: string | null;
  /** Creator's current balance as percent of supply, when derivable. */
  creatorPct?: number;
  /** Other tokens the same creator deployed (RugCheck `creatorTokens`). */
  creatorTokenCount?: number;
  totalHolders?: number;
  totalMarketLiquidity?: number;
  /** True when the full report was fetched (authorities/holders are trustworthy). */
  fullReport: boolean;
}

export interface TokenFacts {
  mint: string;
  symbol?: string;
  name?: string;
  /** null when DexScreener has no pair for this mint. */
  dex: DexFacts | null;
  /** null when RugCheck could not be reached (429/5xx/timeout). */
  rug: RugFacts | null;
  /** Where the mint was discovered: dexscreener profiles/boosts, pump.fun, manual. */
  source?: string;
  pumpfun?: boolean;
}

export interface ScoreResult {
  /** 0–10 integer: number of verifiable checks that passed. 10 = "no red flag I can verify". */
  redFlagScore: number;
  flags: Flag[];
}

export interface TokenLinks {
  dexscreener: string;
  rugcheck: string;
  solscan: string;
  pumpfun?: string;
}

/** Persisted row (setting "memecoin.tokens"). */
export interface StoredToken {
  mint: string;
  symbol: string;
  name: string;
  firstSeenAt: number;
  lastScoredAt: number;
  redFlagScore: number;
  flags: Flag[];
  priceUsd: number | null;
  liquidityUsd: number | null;
  volumeH24: number | null;
  buysH1: number | null;
  sellsH1: number | null;
  pairCreatedAt: number | null;
  fdv: number | null;
  rugScore: number | null;
  source: string;
  pumpfun: boolean;
  links: TokenLinks;
}

export interface AlertRecord {
  mint: string;
  at: number;
  score: number;
}

export interface PaperPosition {
  id: string;
  mint: string;
  symbol: string;
  qty: number;
  entryPrice: number;
  entryAt: number;
  /** USD spent at entry (qty × entryPrice). */
  costUsd: number;
  closedAt: number | null;
  exitPrice: number | null;
}

export interface PaperSettings {
  /** Virtual USD the paper account starts with (default 1000). Never real money. */
  startingBalanceUsd: number;
}

export interface MemecoinSettings {
  /** Alert when redFlagScore ≥ threshold (default 10). */
  alertThreshold: number;
  /** Alert only when DexScreener liquidity ≥ this (default 10 000 USD). */
  minLiquidityUsd: number;
}

export const RESEARCH_ONLY_LINE = "Research only — red-flag score, not a buy signal. No trading.";
