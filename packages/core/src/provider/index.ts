// Provider layer barrel + selection (spec §3).
import fs from "node:fs";
import type { Provider, ProviderId, ProviderTurnRequest } from "../types";
import { AnthropicProvider, DEFAULT_FAST_MODEL, DEFAULT_MODEL, detectAnthropicCredentials } from "./anthropic";
import { ClaudeCliProvider, type CliSessionStore, DEFAULT_CLAUDE_BIN } from "./claude-cli";
import { NoneProvider } from "./none";

export { AnthropicProvider, ClaudeCliProvider, NoneProvider, DEFAULT_MODEL, DEFAULT_FAST_MODEL, DEFAULT_CLAUDE_BIN, detectAnthropicCredentials };
export type { AnthropicProviderOptions, CredentialSource } from "./anthropic";
export type { ClaudeCliProviderOptions, CliLine, CliProcess, CliRateLimit, CliRateLimitWindow, CliSessionRecord, CliSessionStore, SpawnFn } from "./claude-cli";
// NOTE: `buildSystemBlocks` (Anthropic cache-block mapper) is intentionally NOT re-exported
// here: @jarvis/core exports the persona builder under that name. Import it from
// "./provider/anthropic" when you need the API-shaped one.
export {
  buildTools,
  buildUserContent,
  mapAnthropicError,
  prepareMessages,
  toolResultBlock,
} from "./anthropic";
export { deriveConversationKey, parseCliLine, renderHistory, stopReasonFor, stripMcpPrefix, clampAutocompact, getCliRateLimit, setCliRateLimit, MCP_TOOL_PREFIX, TOOL_SEARCH_TOOL, CLI_ISOLATION_SETTINGS } from "./claude-cli";
export type { CliStreamOptions } from "./claude-cli";
export { SETUP_INSTRUCTIONS } from "./none";
export { ProviderError, asProviderError, isProviderError } from "./errors";
export type { ProviderErrorKind } from "./errors";

export interface SelectProviderOptions {
  /** Decrypted `anthropic.apiKey` secret, if the user saved one. */
  apiKey?: string | null;
  /** Path to the `claude` binary (settings), default ~/.local/bin/claude. */
  claudeBin?: string;
  /** User preference (settings `agent.provider`). "auto"/undefined → best available. */
  preferred?: ProviderId | "auto";
  model?: string;
  fastModel?: string;
  effort?: ProviderTurnRequest["effort"];
  /** MCP bridge config path for the CLI provider. */
  mcpConfigPath?: string;
  /** Sandbox cwd for the CLI provider. */
  cliCwd?: string;
  /** CLI provider: defer non-core MCP tools behind ToolSearch (default true). */
  cliDeferTools?: boolean;
  /** CLI provider: durable store for session ids, so `--resume` survives a restart. */
  cliSessionStore?: CliSessionStore;
  /** CLI provider: sessions idle longer than this start over (default: never). */
  cliSessionMaxIdleMs?: number;
  /** Test seams. */
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  fileExists?: (p: string) => boolean;
  /** PATH lookup (default `Bun.which`); returns the absolute path or null. */
  which?: (name: string) => string | null;
}

/** Env var holding a Claude Code subscription token (`claude setup-token`); lets the CLI run headless on a hub. */
export const CLAUDE_OAUTH_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";

const defaultWhich = (name: string): string | null => {
  try {
    return typeof Bun !== "undefined" && typeof Bun.which === "function" ? Bun.which(name) : null;
  } catch {
    return null;
  }
};

/**
 * Resolve the `claude` binary: the configured path when it exists, else `claude` on PATH
 * (e.g. `npm i -g @anthropic-ai/claude-code` on a Linux hub puts it in /usr/bin or
 * /usr/local/bin, not ~/.local/bin). Returns null when neither exists.
 */
export function resolveClaudeBin(opts: { claudeBin?: string; fileExists?: (p: string) => boolean; which?: (name: string) => string | null } = {}): string | null {
  const fileExists = opts.fileExists ?? ((p: string) => fs.existsSync(p));
  const which = opts.which ?? defaultWhich;
  const configured = opts.claudeBin || DEFAULT_CLAUDE_BIN;
  if (fileExists(configured)) return configured;
  const onPath = which("claude");
  if (onPath && fileExists(onPath)) return onPath;
  return null;
}

/** Does the environment carry a Claude Code subscription token (counts as a CLI credential)? */
export function hasClaudeCliToken(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env[CLAUDE_OAUTH_TOKEN_ENV]?.trim();
}

export interface ProviderSelection {
  provider: Provider;
  /** Why this provider was chosen (for /api/system and logs). */
  reason: string;
}

/**
 * Pick the best provider: Anthropic when a key/profile exists (or is preferred and
 * available), else the `claude` CLI when the binary exists, else NoneProvider.
 */
export function selectProviderWithReason(opts: SelectProviderOptions = {}): ProviderSelection {
  const fileExists = opts.fileExists ?? ((p: string) => fs.existsSync(p));
  const resolved = resolveClaudeBin({ claudeBin: opts.claudeBin, fileExists, which: opts.which });
  const claudeBin = resolved ?? (opts.claudeBin || DEFAULT_CLAUDE_BIN);
  const creds = detectAnthropicCredentials({ apiKey: opts.apiKey, env: opts.env, configDir: opts.configDir });
  const cliAvailable = resolved !== null;
  // A subscription token in the environment is a CLI credential: with it the CLI works
  // headless (cloud hub) and, absent explicit Anthropic credentials, it is the reason to
  // pick the CLI. It never outranks an explicit API key/preference.
  const cliToken = hasClaudeCliToken(opts.env ?? process.env);
  const cliWhy = `claude binary at ${claudeBin}${cliToken ? ` + ${CLAUDE_OAUTH_TOKEN_ENV}` : ""}`;

  const anthropic = () =>
    new AnthropicProvider({
      apiKey: opts.apiKey,
      model: opts.model,
      fastModel: opts.fastModel,
      effort: opts.effort,
      env: opts.env,
      configDir: opts.configDir,
    });
  const cli = () =>
    new ClaudeCliProvider({
      claudeBin,
      mcpConfigPath: opts.mcpConfigPath,
      cwd: opts.cliCwd,
      fileExists,
      // The chosen model and effort are passed to the CLI (`--model`, `--effort`): without
      // them every turn ran on whatever the owner's own Claude Code happened to default to.
      model: opts.model,
      fastModel: opts.fastModel,
      effort: opts.effort,
      ...(opts.cliDeferTools !== undefined ? { deferTools: opts.cliDeferTools } : {}),
      ...(opts.cliSessionStore ? { sessionStore: opts.cliSessionStore } : {}),
      ...(opts.cliSessionMaxIdleMs ? { sessionMaxIdleMs: opts.cliSessionMaxIdleMs } : {}),
    });

  const preferred = opts.preferred ?? "auto";
  if (preferred === "claude-cli") {
    if (cliAvailable) return { provider: cli(), reason: `preferred: claude-cli (${cliWhy})` };
    if (creds.available) return { provider: anthropic(), reason: `claude-cli preferred but binary missing at ${claudeBin}; using Anthropic API (${creds.source})` };
  }
  if (preferred === "anthropic") {
    if (creds.available) return { provider: anthropic(), reason: `preferred: anthropic (${creds.source})` };
    if (cliAvailable) return { provider: cli(), reason: "anthropic preferred but no credentials; falling back to claude-cli" };
  }
  if (creds.available) return { provider: anthropic(), reason: `anthropic credentials found (${creds.source})` };
  if (cliAvailable) return { provider: cli(), reason: `no Anthropic credentials; using ${cliWhy}` };
  return {
    provider: new NoneProvider(
      `No Anthropic credentials found and no claude binary at ${claudeBin} or on PATH${cliToken ? ` (${CLAUDE_OAUTH_TOKEN_ENV} is set but the CLI is not installed: npm i -g @anthropic-ai/claude-code)` : ""}.`,
    ),
    reason: "no provider available",
  };
}

/** Convenience: just the Provider. */
export function selectProvider(opts: SelectProviderOptions = {}): Provider {
  return selectProviderWithReason(opts).provider;
}
