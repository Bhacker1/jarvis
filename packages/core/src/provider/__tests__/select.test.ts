import { describe, expect, test } from "bun:test";
import { AnthropicProvider, ClaudeCliProvider, NoneProvider, selectProvider, selectProviderWithReason } from "../index";

const NO_ENV: NodeJS.ProcessEnv = { HOME: "/nonexistent-home-for-tests" };
const NO_DIR = "/nonexistent/anthropic-config";
const BIN = "/fake/bin/claude";
const has = (p: string) => p === BIN;
const none = () => false;

describe("selectProvider", () => {
  test("API key → anthropic", () => {
    const sel = selectProviderWithReason({ apiKey: "sk-ant-x", env: NO_ENV, configDir: NO_DIR, fileExists: has, claudeBin: BIN });
    expect(sel.provider).toBeInstanceOf(AnthropicProvider);
    expect(sel.reason).toContain("apiKey");
  });

  test("env credentials beat an available CLI", () => {
    const p = selectProvider({ env: { ANTHROPIC_API_KEY: "k" }, configDir: NO_DIR, fileExists: has, claudeBin: BIN });
    expect(p).toBeInstanceOf(AnthropicProvider);
    expect(p.describe().ready).toBe(true);
  });

  test("no credentials + CLI binary → claude-cli with executesToolsItself", () => {
    const p = selectProvider({ env: NO_ENV, configDir: NO_DIR, fileExists: has, claudeBin: BIN, mcpConfigPath: "/tmp/mcp.json" });
    expect(p).toBeInstanceOf(ClaudeCliProvider);
    expect(p.executesToolsItself).toBe(true);
    expect(p.describe().ready).toBe(true);
  });

  test("nothing available → NoneProvider whose stream explains setup", async () => {
    const p = selectProvider({ env: NO_ENV, configDir: NO_DIR, fileExists: none, claudeBin: BIN });
    expect(p).toBeInstanceOf(NoneProvider);
    const d = p.describe();
    expect(d.ready).toBe(false);
    expect(d.detail).toContain(BIN);
    const events = [];
    for await (const ev of p.stream({ model: "x", system: [], messages: [], tools: [] })) events.push(ev);
    const end = events.find((e) => e.type === "message_end");
    expect(end).toBeDefined();
    expect(end && end.type === "message_end" && end.stopReason).toBe("end_turn");
    expect(JSON.stringify(end)).toContain("ANTHROPIC_API_KEY");
    await expect(p.complete({ prompt: "x" })).rejects.toMatchObject({ kind: "config" });
  });

  test("preferred=claude-cli wins when the binary exists even with a key", () => {
    const p = selectProvider({ preferred: "claude-cli", apiKey: "k", env: NO_ENV, configDir: NO_DIR, fileExists: has, claudeBin: BIN });
    expect(p).toBeInstanceOf(ClaudeCliProvider);
  });

  test("preferred=claude-cli without binary falls back to anthropic when a key exists", () => {
    const sel = selectProviderWithReason({ preferred: "claude-cli", apiKey: "k", env: NO_ENV, configDir: NO_DIR, fileExists: none, claudeBin: BIN });
    expect(sel.provider).toBeInstanceOf(AnthropicProvider);
    expect(sel.reason).toContain("binary missing");
  });

  test("preferred=anthropic without credentials falls back to the CLI", () => {
    const sel = selectProviderWithReason({ preferred: "anthropic", env: NO_ENV, configDir: NO_DIR, fileExists: has, claudeBin: BIN });
    expect(sel.provider).toBeInstanceOf(ClaudeCliProvider);
    expect(sel.reason).toContain("no credentials");
  });

  test("model / fastModel settings reach the Anthropic provider", () => {
    const p = selectProvider({ apiKey: "k", model: "claude-sonnet-5-5", fastModel: "claude-haiku-4-5", env: NO_ENV, configDir: NO_DIR, fileExists: none }) as AnthropicProvider;
    expect(p.model).toBe("claude-sonnet-5-5");
    expect(p.fastModel).toBe("claude-haiku-4-5");
  });
});

// --- cloud hub: `claude` on PATH + CLAUDE_CODE_OAUTH_TOKEN --------------------------
import { CLAUDE_OAUTH_TOKEN_ENV, hasClaudeCliToken, resolveClaudeBin } from "../index";

describe("selectProvider on a Linux hub", () => {
  const PATH_BIN = "/usr/bin/claude";
  const onPath = (p: string) => p === PATH_BIN;
  const which = (n: string) => (n === "claude" ? PATH_BIN : null);
  const noWhich = () => null;

  test("resolveClaudeBin: configured path wins, else PATH, else null", () => {
    expect(resolveClaudeBin({ claudeBin: BIN, fileExists: has, which })).toBe(BIN);
    expect(resolveClaudeBin({ claudeBin: BIN, fileExists: onPath, which })).toBe(PATH_BIN);
    expect(resolveClaudeBin({ claudeBin: BIN, fileExists: none, which })).toBeNull();
    // `which` returning a path that does not exist is ignored.
    expect(resolveClaudeBin({ claudeBin: BIN, fileExists: none, which: () => "/ghost/claude" })).toBeNull();
    expect(resolveClaudeBin({ claudeBin: BIN, fileExists: onPath, which: noWhich })).toBeNull();
  });

  test("finds `claude` on PATH when ~/.local/bin/claude is missing (npm -g install on Linux)", () => {
    const sel = selectProviderWithReason({ env: NO_ENV, configDir: NO_DIR, fileExists: onPath, claudeBin: BIN, which });
    expect(sel.provider).toBeInstanceOf(ClaudeCliProvider);
    expect(sel.provider.describe().ready).toBe(true);
    expect(sel.reason).toContain(PATH_BIN);
    // The CLI provider is pointed at the PATH binary, not the missing default.
    expect((sel.provider as ClaudeCliProvider).binaryAvailable()).toBe(true);
  });

  test("preferred=claude-cli also honours the PATH binary", () => {
    const sel = selectProviderWithReason({ preferred: "claude-cli", apiKey: "k", env: NO_ENV, configDir: NO_DIR, fileExists: onPath, claudeBin: BIN, which });
    expect(sel.provider).toBeInstanceOf(ClaudeCliProvider);
    expect(sel.reason).toContain(PATH_BIN);
  });

  test("CLAUDE_CODE_OAUTH_TOKEN counts as a CLI credential and shows in the reason", () => {
    const env = { ...NO_ENV, [CLAUDE_OAUTH_TOKEN_ENV]: "sk-ant-oat01-x" };
    expect(hasClaudeCliToken(env)).toBe(true);
    expect(hasClaudeCliToken(NO_ENV)).toBe(false);
    expect(hasClaudeCliToken({ [CLAUDE_OAUTH_TOKEN_ENV]: "  " })).toBe(false);
    const sel = selectProviderWithReason({ env, configDir: NO_DIR, fileExists: onPath, claudeBin: BIN, which });
    expect(sel.provider).toBeInstanceOf(ClaudeCliProvider);
    expect(sel.reason).toContain(CLAUDE_OAUTH_TOKEN_ENV);
    // The token is NOT an Anthropic API credential: an explicit API key still wins in auto mode.
    const sel2 = selectProviderWithReason({ apiKey: "k", env, configDir: NO_DIR, fileExists: onPath, claudeBin: BIN, which });
    expect(sel2.provider).toBeInstanceOf(AnthropicProvider);
  });

  test("token set but no binary anywhere → NoneProvider explains the npm install", () => {
    const env = { ...NO_ENV, [CLAUDE_OAUTH_TOKEN_ENV]: "sk-ant-oat01-x" };
    const sel = selectProviderWithReason({ env, configDir: NO_DIR, fileExists: none, claudeBin: BIN, which: noWhich });
    expect(sel.provider).toBeInstanceOf(NoneProvider);
    expect(sel.provider.describe().detail).toContain("@anthropic-ai/claude-code");
  });
});
