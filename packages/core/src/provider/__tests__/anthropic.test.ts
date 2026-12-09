import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import type { StoredMessage } from "../../types";
import {
  AnthropicProvider,
  buildSystemBlocks,
  buildTools,
  detectAnthropicCredentials,
  mapAnthropicError,
  prepareMessages,
  supportsEffort,
  supportsFallbacks,
  THINKING_HEADROOM_TOKENS,
} from "../anthropic";
import { ProviderError } from "../errors";

const NO_ENV: NodeJS.ProcessEnv = { HOME: "/nonexistent-home-for-tests" };
const NO_DIR = "/nonexistent/anthropic-config";

describe("detectAnthropicCredentials", () => {
  test("explicit key wins", () => {
    expect(detectAnthropicCredentials({ apiKey: "sk-ant-x", env: NO_ENV, configDir: NO_DIR })).toEqual({ available: true, source: "apiKey" });
  });
  test("env vars are detected in order", () => {
    expect(detectAnthropicCredentials({ env: { ANTHROPIC_API_KEY: "k" }, configDir: NO_DIR }).source).toBe("env:ANTHROPIC_API_KEY");
    expect(detectAnthropicCredentials({ env: { ANTHROPIC_AUTH_TOKEN: "t" }, configDir: NO_DIR }).source).toBe("env:ANTHROPIC_AUTH_TOKEN");
    expect(detectAnthropicCredentials({ env: { ANTHROPIC_API_KEY: "  " }, configDir: NO_DIR }).available).toBe(false);
  });
  test("a non-empty profile dir counts as credentials", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-profile-"));
    try {
      expect(detectAnthropicCredentials({ env: NO_ENV, configDir: dir }).available).toBe(false);
      // leftovers from `ant` (an empty file, a sub-directory) are not credentials
      fs.writeFileSync(path.join(dir, "empty"), "");
      fs.mkdirSync(path.join(dir, "cache"));
      expect(detectAnthropicCredentials({ env: NO_ENV, configDir: dir }).available).toBe(false);
      fs.writeFileSync(path.join(dir, "credentials.json"), "{}");
      expect(detectAnthropicCredentials({ env: NO_ENV, configDir: dir })).toEqual({ available: true, source: "profile" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test("nothing → not available", () => {
    expect(detectAnthropicCredentials({ env: NO_ENV, configDir: NO_DIR })).toEqual({ available: false, source: null });
  });
});

describe("buildSystemBlocks", () => {
  test("puts cache_control only on the last stable block and drops empties", () => {
    const blocks = buildSystemBlocks(["persona", "", "tool guidance"]);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({ type: "text", text: "persona" });
    expect(blocks[1]).toEqual({ type: "text", text: "tool guidance", cache_control: { type: "ephemeral" } });
    expect(buildSystemBlocks([])).toEqual([]);
  });
});

describe("buildTools", () => {
  test("caps strict tools at the API maximum of 20", () => {
    const specs = Array.from({ length: 44 }, (_, i) => ({
      name: `t${i}`,
      description: "d",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      strict: true,
    }));
    const out = buildTools(specs) as { strict?: boolean }[];
    expect(out.filter((x) => x.strict).length).toBe(20);
    expect(out.length).toBe(44);
  });

  test("maps client tools with strict flag and appends server tools", () => {
    const tools = buildTools(
      [
        { name: "a", description: "A", inputSchema: { type: "object", properties: {}, additionalProperties: false }, strict: true },
        { name: "b", description: "B", inputSchema: { type: "object", properties: {} } },
      ],
      ["web_search", "web_fetch"],
    );
    expect(tools).toHaveLength(4);
    expect(tools[0]).toMatchObject({ name: "a", strict: true, input_schema: { type: "object", additionalProperties: false } });
    expect((tools[1] as { strict?: boolean }).strict).toBeUndefined();
    expect(tools[2]).toEqual({ type: "web_search_20260209", name: "web_search", max_uses: 5 });
    expect(tools[3]).toEqual({ type: "web_fetch_20260209", name: "web_fetch", max_uses: 5 });
  });
});

describe("prepareMessages (window alignment, context stripping, thinking replay)", () => {
  const thinking = { type: "thinking", thinking: "hmm", signature: "sig" } as const;
  const text = { type: "text", text: "Hello, sir." } as const;
  const ctx = (now: string) => ({ type: "text", text: `<context>\nnow: ${now}\n</context>` }) as const;
  const history: StoredMessage[] = [
    { role: "user", content: [ctx("t1"), { type: "text", text: "hi" }], text: "hi", createdAt: 1 },
    { role: "assistant", content: [thinking, text], text: "Hello, sir.", model: "claude-opus-5-5", createdAt: 2 },
    { role: "assistant", content: [thinking], text: "", model: "claude-opus-5-5", createdAt: 3 },
    { role: "user", content: [ctx("t2"), { type: "text", text: "and?" }], text: "and?", createdAt: 4 },
  ];

  test("same model → thinking replayed unchanged; stale <context> removed from earlier user turns", () => {
    const out = prepareMessages(history, "claude-opus-5-5");
    expect(out).toHaveLength(4);
    expect(out[0].content).toEqual([{ type: "text", text: "hi" }]);
    expect(out[1].content).toEqual([thinking, text]);
    expect(out[2].content).toEqual([thinking]);
    // last user message keeps its context and carries the cache breakpoint
    expect(out[3].content).toEqual([ctx("t2"), { type: "text", text: "and?", cache_control: { type: "ephemeral" } }]);
  });

  test("during a tool loop the turn's own user message keeps its <context> (the tool_result carrier is not 'the last user message')", () => {
    const midTurn: StoredMessage[] = [
      ...history,
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "recall", input: {} }], text: "", model: "claude-opus-5-5", createdAt: 5 },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "[]" }] }], text: "", createdAt: 6 },
    ];
    const out = prepareMessages(midTurn, "claude-opus-5-5");
    expect(out[0].content).toEqual([{ type: "text", text: "hi" }]); // an earlier turn: stripped
    expect(out[3].content).toEqual([ctx("t2"), { type: "text", text: "and?" }]); // this turn: unchanged between rounds
    expect((out[5].content as { type: string }[])[0]!.type).toBe("tool_result");
  });

  test("different model → thinking is NOT stripped client-side (server drops unbound blocks)", () => {
    const out = prepareMessages(history, "claude-sonnet-5-5");
    expect(out).toHaveLength(4);
    expect(out[1].content).toEqual([thinking, text]);
  });

  test("window never starts on an assistant or tool_result-only message", () => {
    const toolResult = { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "[]" }] } as const;
    const cut: StoredMessage[] = [
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "x", input: {} }], text: "", createdAt: 1 },
      { role: "user", content: [toolResult], text: "", createdAt: 2 },
      { role: "assistant", content: [text], text: "Hello, sir.", createdAt: 3 },
      { role: "user", content: "next", text: "next", createdAt: 4 },
      { role: "assistant", content: [text], text: "Hello, sir.", createdAt: 5 },
    ];
    const out = prepareMessages(cut, "m");
    expect(out.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(out[0].content).toBe("next");
  });

  test("messages without a stored model are replayed as-is", () => {
    const out = prepareMessages([{ role: "user", content: "q", text: "q", createdAt: 0 }, { role: "assistant", content: [thinking, text], text: "", createdAt: 1 }], "claude-sonnet-5-5");
    expect(out[1].content).toEqual([thinking, { ...text, cache_control: { type: "ephemeral" } }]);
  });

  test("blank string messages are dropped", () => {
    expect(prepareMessages([{ role: "user", content: "   ", text: "", createdAt: 1 }], "m")).toEqual([]);
  });
});

describe("supportsEffort (effort / adaptive thinking / fallbacks gate)", () => {
  test("current models yes, Haiku 4.5 and Sonnet 4.5 no", () => {
    expect(supportsEffort("claude-opus-5-5")).toBe(true);
    expect(supportsEffort("claude-sonnet-5-5")).toBe(true);
    expect(supportsEffort("claude-opus-4-5")).toBe(true);
    expect(supportsEffort("claude-sonnet-4-6")).toBe(true);
    expect(supportsEffort("claude-fable-5-1")).toBe(true);
    expect(supportsEffort("claude-haiku-4-5")).toBe(false);
    expect(supportsEffort("claude-sonnet-4-5")).toBe(false);
    expect(supportsEffort("claude-3-5-haiku-latest")).toBe(false);
  });
});

describe("AnthropicProvider messages", () => {
  const p = new AnthropicProvider({ env: NO_ENV, configDir: NO_DIR });

  test("toolResultsMessage → ONE user message, all results, is_error flagged, images/json mapped", () => {
    const msg = p.toolResultsMessage([
      { toolUseId: "t1", result: { content: [{ type: "text", text: "ok" }] } },
      { toolUseId: "t2", result: { content: [{ type: "text", text: "nope" }], isError: true } },
      { toolUseId: "t3", result: { content: [{ type: "image", mediaType: "image/png", dataBase64: "QUJD" }, { type: "json", value: { a: 1 } }] } },
      { toolUseId: "t4", result: { content: [] } },
    ]);
    expect(msg.role).toBe("user");
    expect(msg.provider).toBe("anthropic");
    const blocks = msg.content as Array<Record<string, unknown>>;
    expect(blocks).toHaveLength(4);
    expect(blocks.every((b) => b.type === "tool_result")).toBe(true);
    expect(blocks[0]).toMatchObject({ tool_use_id: "t1", content: [{ type: "text", text: "ok" }] });
    expect(blocks[0].is_error).toBeUndefined();
    expect(blocks[1]).toMatchObject({ tool_use_id: "t2", is_error: true });
    const t3 = blocks[2].content as Array<Record<string, unknown>>;
    expect(t3[0]).toEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } });
    expect(t3[1]).toEqual({ type: "text", text: '{\n  "a": 1\n}' });
    expect(blocks[3].content).toEqual([{ type: "text", text: "(no output)" }]);
    expect(msg.text).toContain("ok");
    expect(msg.text).toContain("[tool error] nope");
  });

  test("userMessage renders a leading <context> block, then images, then text", () => {
    const msg = p.userMessage("What's next?", {
      contextBlock: "now: 10:00",
      images: [{ mediaType: "image/jpg", dataBase64: "AAA" }, { mediaType: "application/pdf", dataBase64: "BBB" }],
    });
    const blocks = msg.content as Array<Record<string, unknown>>;
    expect(blocks).toHaveLength(3); // pdf skipped
    expect(blocks[0]).toEqual({ type: "text", text: "<context>\nnow: 10:00\n</context>" });
    expect(blocks[1]).toMatchObject({ type: "image", source: { media_type: "image/jpeg" } });
    expect(blocks[2]).toEqual({ type: "text", text: "What's next?" });
    expect(msg.text).toBe("What's next?");
  });

  test("userMessage without extras is a single text block", () => {
    expect(p.userMessage("hi").content).toEqual([{ type: "text", text: "hi" }]);
  });

  test("describe() reports not ready without any credentials", () => {
    const d = p.describe();
    expect(d.ready).toBe(false);
    expect(d.detail).toContain("ANTHROPIC_API_KEY");
    expect(new AnthropicProvider({ apiKey: "sk-ant-test", env: NO_ENV, configDir: NO_DIR }).describe()).toMatchObject({ ready: true, model: "claude-opus-5-5" });
  });
});

describe("mapAnthropicError", () => {
  const headers = new Headers();
  test("authentication → auth, not retryable", () => {
    const e = mapAnthropicError(new Anthropic.AuthenticationError(401, { error: { message: "bad key" } }, "bad key", headers));
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.kind).toBe("auth");
    expect(e.retryable).toBe(false);
  });
  test("rate limit → retryable", () => {
    const e = mapAnthropicError(new Anthropic.RateLimitError(429, undefined, "slow down", headers));
    expect(e.kind).toBe("rate_limit");
    expect(e.retryable).toBe(true);
  });
  test("5xx → api retryable, 4xx → api not retryable", () => {
    expect(mapAnthropicError(new Anthropic.InternalServerError(503, undefined, "down", headers))).toMatchObject({ kind: "api", status: 503, retryable: true });
    expect(mapAnthropicError(new Anthropic.BadRequestError(400, undefined, "bad", headers))).toMatchObject({ kind: "api", status: 400, retryable: false });
  });
  test("connection errors → connection retryable", () => {
    expect(mapAnthropicError(new Anthropic.APIConnectionError({ message: "ECONNRESET" }))).toMatchObject({ kind: "connection", retryable: true });
    expect(mapAnthropicError(new Anthropic.APIConnectionTimeoutError())).toMatchObject({ kind: "connection", retryable: true });
  });
  test("abort and unknowns", () => {
    expect(mapAnthropicError(new Anthropic.APIUserAbortError()).kind).toBe("aborted");
    expect(mapAnthropicError(new Error("x")).kind).toBe("unknown");
    const pe = new ProviderError({ kind: "cli", message: "m" });
    expect(mapAnthropicError(pe)).toBe(pe);
  });
});

describe("AnthropicProvider on models that think by default (Haiku 5.5, Fable 5.2)", () => {
  function recordingClient(reply: unknown[] = [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text: "A summary." }]) {
    const created: Record<string, unknown>[] = [];
    const streamed: Record<string, unknown>[] = [];
    const client = {
      beta: {
        messages: {
          create: async (params: Record<string, unknown>) => {
            created.push(params);
            return { content: reply };
          },
          stream: (params: Record<string, unknown>) => {
            streamed.push(params);
            return {
              async *[Symbol.asyncIterator]() {},
              finalMessage: async () => ({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }),
            };
          },
        },
      },
    } as unknown as Anthropic;
    return { client, created, streamed };
  }

  test("fallbacks exist for Opus/Sonnet/Fable, never for Haiku", () => {
    expect(supportsFallbacks("claude-fable-5-2")).toBe(true);
    expect(supportsFallbacks("claude-opus-5-5")).toBe(true);
    expect(supportsFallbacks("claude-haiku-5-5")).toBe(false);
    expect(supportsFallbacks("claude-haiku-4-5")).toBe(false);
    expect(supportsFallbacks("claude-haiku-6")).toBe(false);
    expect(supportsEffort("claude-haiku-5-5")).toBe(true);
    expect(supportsEffort("claude-fable-5-2")).toBe(true);
  });

  test("a Haiku 5.5 chat turn sends effort and adaptive thinking but no fallbacks", async () => {
    const { client, streamed } = recordingClient();
    const p = new AnthropicProvider({ apiKey: "k", client });
    const user: StoredMessage = { role: "user", content: [{ type: "text", text: "hi" }], text: "hi", createdAt: 1 };
    for await (const _ of p.stream({ model: "claude-haiku-5-5", effort: "low", system: ["S"], messages: [user], tools: [] })) void _;
    expect(streamed[0]!.output_config).toEqual({ effort: "low" });
    expect(streamed[0]!.fallbacks).toBeUndefined();
    expect(streamed[0]!.betas).toEqual(["thinking-binding-controls-2026-08-01"]);
    for await (const _ of p.stream({ model: "claude-fable-5-2", effort: "high", system: ["S"], messages: [user], tools: [] })) void _;
    expect(streamed[1]!.fallbacks).toBe("default");
    expect(streamed[1]!.betas).toContain("server-side-fallback-2026-07-01");
  });

  test("utility completions run at low effort with room to think, and read text by block type", async () => {
    const { client, created } = recordingClient();
    const p = new AnthropicProvider({ apiKey: "k", client });
    const res = await p.complete({ prompt: "Summarise.", maxTokens: 600 });
    expect(res.text).toBe("A summary."); // the leading thinking block is not the answer
    expect(created[0]!.model).toBe("claude-haiku-5-5");
    expect(created[0]!.max_tokens).toBe(600 + THINKING_HEADROOM_TOKENS);
    expect(created[0]!.output_config).toEqual({ effort: "low" });

    await p.complete({ prompt: "Extract.", jsonSchema: { type: "object" }, effort: "medium" });
    expect(created[1]!.output_config).toEqual({ effort: "medium", format: { type: "json_schema", schema: { type: "object" } } });

    await p.complete({ prompt: "Ack.", model: "claude-haiku-4-5", maxTokens: 60 });
    expect(created[2]!.max_tokens).toBe(60); // no thinking, no headroom, no effort
    expect(created[2]!.output_config).toBeUndefined();
  });
});
