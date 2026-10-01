// Provider layer barrel + selection (spec §3).
import fs from "node:fs";
import type { Provider, ProviderId, ProviderTurnRequest } from "../types";
import { AnthropicProvider, DEFAULT_FAST_MODEL, DEFAULT_MODEL, detectAnthropicCredentials } from "./anthropic";
import { ClaudeCliProvider, DEFAULT_CLAUDE_BIN } from "./claude-cli";
import { NoneProvider } from "./none";

export { AnthropicProvider, ClaudeCliProvider, NoneProvider, DEFAULT_MODEL, DEFAULT_FAST_MODEL, DEFAULT_CLAUDE_BIN, detectAnthropicCredentials };
export type { AnthropicProviderOptions, CredentialSource } from "./anthropic";
export type { ClaudeCliProviderOptions, CliLine, CliProcess, SpawnFn } from "./claude-cli";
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
export { deriveConversationKey, parseCliLine, renderHistory, stopReasonFor, stripMcpPrefix, MCP_TOOL_PREFIX } from "./claude-cli";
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
  /** Test seams. */
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  fileExists?: (p: string) => boolean;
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
  const claudeBin = opts.claudeBin || DEFAULT_CLAUDE_BIN;
  const creds = detectAnthropicCredentials({ apiKey: opts.apiKey, env: opts.env, configDir: opts.configDir });
  const cliAvailable = fileExists(claudeBin);

  const anthropic = () =>
    new AnthropicProvider({
      apiKey: opts.apiKey,
      model: opts.model,
      fastModel: opts.fastModel,
      effort: opts.effort,
      env: opts.env,
      configDir: opts.configDir,
    });
  const cli = () => new ClaudeCliProvider({ claudeBin, mcpConfigPath: opts.mcpConfigPath, cwd: opts.cliCwd, fileExists });

  const preferred = opts.preferred ?? "auto";
  if (preferred === "claude-cli") {
    if (cliAvailable) return { provider: cli(), reason: "preferred: claude-cli" };
    if (creds.available) return { provider: anthropic(), reason: `claude-cli preferred but binary missing at ${claudeBin}; using Anthropic API (${creds.source})` };
  }
  if (preferred === "anthropic") {
    if (creds.available) return { provider: anthropic(), reason: `preferred: anthropic (${creds.source})` };
    if (cliAvailable) return { provider: cli(), reason: "anthropic preferred but no credentials; falling back to claude-cli" };
  }
  if (creds.available) return { provider: anthropic(), reason: `anthropic credentials found (${creds.source})` };
  if (cliAvailable) return { provider: cli(), reason: `no Anthropic credentials; using claude binary at ${claudeBin}` };
  return {
    provider: new NoneProvider(`No Anthropic credentials found and no claude binary at ${claudeBin}.`),
    reason: "no provider available",
  };
}

/** Convenience: just the Provider. */
export function selectProvider(opts: SelectProviderOptions = {}): Provider {
  return selectProviderWithReason(opts).provider;
}
