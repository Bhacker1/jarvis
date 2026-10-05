// memecoin connector — links, input parsing and model/Telegram text. Pure.
import { fmtNum } from "../../_util/web-fetch";
import { isMint } from "./sources";
import { formatAge } from "./scoring";
import { RESEARCH_ONLY_LINE, type Flag, type StoredToken, type TokenLinks } from "./types";

/** Links are constructed, never fetched (Solscan in particular). */
export function tokenLinks(mint: string, pumpfun: boolean): TokenLinks {
  return {
    dexscreener: `https://dexscreener.com/solana/${mint}`,
    rugcheck: `https://rugcheck.xyz/tokens/${mint}`,
    solscan: `https://solscan.io/token/${mint}`,
    ...(pumpfun ? { pumpfun: `https://pump.fun/coin/${mint}` } : {}),
  };
}

/** pump.fun mints end in "pump"; a pump.fun URL also counts. */
export function looksPumpfun(mint: string, source?: string): boolean {
  return /pump$/i.test(mint) || source === "pump.fun";
}

export type MintInput = { kind: "mint"; mint: string } | { kind: "pair"; pair: string } | { kind: "invalid"; reason: string };

/**
 * Accept a raw mint or a DexScreener / pump.fun / Solscan / RugCheck URL.
 * DexScreener URLs may carry a pair address (resolved by the caller).
 */
export function parseMintInput(raw: string): MintInput {
  const s = String(raw ?? "").trim();
  if (!s) return { kind: "invalid", reason: "empty input" };
  if (isMint(s)) return { kind: "mint", mint: s };
  let u: URL;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return { kind: "invalid", reason: "not a Solana mint address or a supported URL" };
  }
  const host = u.hostname.replace(/^www\./, "");
  const parts = u.pathname.split("/").filter(Boolean);
  const last = parts[parts.length - 1] ?? "";
  if (host.endsWith("dexscreener.com")) {
    if (parts[0] !== "solana" || !last) return { kind: "invalid", reason: "only dexscreener.com/solana/… URLs are supported" };
    // Token pages are /solana/{mint}; pair pages are /solana/{pairAddress} (same shape → resolve both ways).
    if (!isMint(last)) return { kind: "invalid", reason: "DexScreener URL does not contain a Solana address" };
    return /pump$/i.test(last) ? { kind: "mint", mint: last } : { kind: "pair", pair: last };
  }
  if (host.endsWith("pump.fun") || host.endsWith("solscan.io") || host.endsWith("rugcheck.xyz")) {
    return isMint(last) ? { kind: "mint", mint: last } : { kind: "invalid", reason: "URL does not end in a Solana mint address" };
  }
  return { kind: "invalid", reason: `unsupported host ${host}` };
}

export function scoreTag(score: number): string {
  return `${score}/10`;
}

export function formatFlags(flags: Flag[]): string {
  const mark = { pass: "pass", fail: "FAIL", unknown: "unknown" } as const;
  return flags.map((f) => `  [${mark[f.status]}] ${f.label} — ${f.detail}`).join("\n");
}

const usd = (n: number | null | undefined) => (n === null || n === undefined ? "n/a" : `$${fmtNum(n)}`);

/** One token, compact, for the model. */
export function formatToken(t: StoredToken, now = Date.now(), withFlags = false): string {
  const age = t.pairCreatedAt ? formatAge(now - t.pairCreatedAt) : "n/a";
  const txns = t.buysH1 !== null && t.sellsH1 !== null ? `${t.buysH1}b/${t.sellsH1}s` : "n/a";
  const head = `${t.symbol || "?"} (${t.name || t.mint.slice(0, 8)}) — score ${scoreTag(t.redFlagScore)} · liq ${usd(t.liquidityUsd)} · 24h vol ${usd(t.volumeH24)} · 1h ${txns} · age ${age} · price ${t.priceUsd === null ? "n/a" : `$${t.priceUsd.toPrecision(4)}`}\n  ${t.links.dexscreener}`;
  return withFlags ? `${head}\n${formatFlags(t.flags)}` : head;
}

/** Telegram plain text for alert candidates: one block per token, links on their own lines, research line last. */
export function formatAlertText(tokens: StoredToken[], now = Date.now()): string {
  if (!tokens.length) return "";
  const blocks = tokens.map((t) => {
    const age = t.pairCreatedAt ? formatAge(now - t.pairCreatedAt) : "n/a";
    const lines = [
      `${t.symbol || "?"} — red-flag score ${scoreTag(t.redFlagScore)}`,
      `Liquidity ${usd(t.liquidityUsd)} · age ${age}`,
      t.links.dexscreener,
      t.links.rugcheck,
      t.links.solscan,
    ];
    if (t.links.pumpfun) lines.push(t.links.pumpfun);
    return lines.join("\n");
  });
  return `Memecoin research — ${tokens.length} token${tokens.length > 1 ? "s" : ""} with no verifiable red flag\n\n${blocks.join("\n\n")}\n\n${RESEARCH_ONLY_LINE}`;
}
