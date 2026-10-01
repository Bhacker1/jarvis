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
