import { describe, expect, test } from "bun:test";
import type { ProviderStreamEvent, StoredMessage } from "../../types";
import { CLI_ISOLATION_SETTINGS, ClaudeCliProvider, type CliProcess, DISALLOWED_TOOLS, TOOL_SEARCH_TOOL, clampAutocompact, deriveConversationKey, parseCliLine, renderHistory, type SpawnFn, stopReasonFor, stripMcpPrefix } from "../claude-cli";

const BIN = "/fake/claude";
const exists = (p: string) => p === BIN;

function fakeProcess(lines: string[], opts: { exitCode?: number; stderr?: string } = {}): CliProcess {
  const enc = new TextEncoder();
  const stdout = new ReadableStream<Uint8Array>({
    start(c) {
      // Deliver in uneven chunks to exercise the line splitter.
      const text = lines.join("\n") + "\n";
      const mid = Math.floor(text.length / 2);
      c.enqueue(enc.encode(text.slice(0, mid)));
      c.enqueue(enc.encode(text.slice(mid)));
      c.close();
    },
  });
  const stderr = new ReadableStream<Uint8Array>({
    start(c) {
      if (opts.stderr) c.enqueue(enc.encode(opts.stderr));
      c.close();
    },
  });
  return { stdout, stderr, exited: Promise.resolve(opts.exitCode ?? 0), kill() {} };
}

function spawnRecorder(lines: string[], opts: { exitCode?: number; stderr?: string } = {}) {
  const calls: string[][] = [];
  const envs: Record<string, string | undefined>[] = [];
  const spawn: SpawnFn = (cmd, o) => {
    calls.push(cmd);
    envs.push(o.env ?? {});
    return fakeProcess(lines, opts);
  };
  return { spawn, calls, envs };
}

const user = (text: string, createdAt = 1): StoredMessage => ({ role: "user", content: [{ type: "text", text }], text, createdAt });
const assistant = (text: string, createdAt = 2): StoredMessage => ({ role: "assistant", content: [{ type: "text", text }], text, createdAt, provider: "claude-cli" });

async function collect(it: AsyncIterable<ProviderStreamEvent>) {
  const out: ProviderStreamEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe("parseCliLine", () => {
  test("init → session id", () => {
    expect(parseCliLine(JSON.stringify({ type: "system", subtype: "init", session_id: "s-1" }))).toEqual({ kind: "init", sessionId: "s-1" });
    expect(parseCliLine(JSON.stringify({ type: "system", subtype: "other" }))).toEqual({ kind: "other", type: "system" });
  });

  test("assistant → text + tool uses with the MCP prefix stripped", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "On it." },
          { type: "tool_use", id: "toolu_1", name: "mcp__jarvis__create_task", input: { title: "x" } },
          { type: "tool_use", id: "toolu_2", name: "mcp__other__thing", input: {} },
        ],
      },
    });
    const parsed = parseCliLine(line);
    expect(parsed).toEqual({
      kind: "assistant",
      text: "On it.",
      blocks: [{ type: "text", text: "On it." }],
      toolUses: [
        { id: "toolu_1", name: "create_task", input: { title: "x" } },
        { id: "toolu_2", name: "mcp__other__thing", input: {} },
      ],
    });
  });

  test("result → usage + error detection", () => {
    const ok = parseCliLine(
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done.", session_id: "s", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 } }),
    );
    expect(ok).toMatchObject({ kind: "result", subtype: "success", isError: false, text: "Done.", sessionId: "s", usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 0 } });
    expect(parseCliLine(JSON.stringify({ type: "result", subtype: "error_max_turns" }))).toMatchObject({ kind: "result", isError: true });
  });

  test("blank, invalid and user lines", () => {
    expect(parseCliLine("")).toBeNull();
    expect(parseCliLine("not json")).toBeNull();
    expect(parseCliLine(JSON.stringify({ type: "user", message: {} }))).toEqual({ kind: "user" });
  });

  test("helpers", () => {
    expect(stripMcpPrefix("mcp__jarvis__recall")).toBe("recall");
    expect(stripMcpPrefix("recall")).toBe("recall");
    expect(stopReasonFor("success")).toBe("end_turn");
    expect(stopReasonFor("error_max_turns")).toBe("max_turns");
    expect(deriveConversationKey([user("hello", 42)])).toBe(deriveConversationKey([user("hello", 42), assistant("hi")]));
    expect(deriveConversationKey([user("hello", 42)])).not.toBe(deriveConversationKey([user("bye", 42)]));
    expect(renderHistory([user("a"), assistant("b")])).toBe("User: a\n\nJARVIS: b");
  });
});

describe("ClaudeCliProvider.stream", () => {
  const turn = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "sess-A" }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Let me check. " }, { type: "tool_use", id: "t1", name: "mcp__jarvis__list_tasks", input: {} }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "[]" }] } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Nothing pending, sir." }] } }),
    JSON.stringify({ type: "result", subtype: "success", result: "Nothing pending, sir.", session_id: "sess-A", usage: { input_tokens: 7, output_tokens: 3 } }),
  ];

  test("maps stream-json to provider events, persists text only, records the session", async () => {
    const { spawn, calls } = spawnRecorder(turn);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists, mcpConfigPath: "/tmp/mcp.json" });
    expect(p.executesToolsItself).toBe(true);
    const messages = [user("anything pending?", 100)];
    const events = await collect(p.stream({ model: "claude-opus-5-5", system: ["Persona", "Guidance"], messages, tools: [] }));

    expect(events.map((e) => e.type)).toEqual(["text_delta", "tool_use", "text_delta", "message_end"]);
    expect(events[1]).toEqual({ type: "tool_use", id: "t1", name: "list_tasks", input: {} });
    const end = events[3];
    expect(end.type === "message_end" && end.stopReason).toBe("end_turn");
    expect(end.type === "message_end" && end.content).toEqual([
      { type: "text", text: "Let me check. " },
      { type: "text", text: "Nothing pending, sir." },
    ]);
    expect(end.type === "message_end" && end.usage).toEqual({ inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 });

    const argv = calls[0];
    expect(argv[0]).toBe(BIN);
    expect(argv.slice(1, 3)).toEqual(["-p", "anything pending?"]);
    expect(argv).toContain("--output-format");
    expect(argv).toContain("stream-json");
    expect(argv).toContain("--verbose");
    expect(argv).toContain("--strict-mcp-config");
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
    // No Claude Code built-ins except ToolSearch, which defers the bridge's non-core tools.
    expect(argv[argv.indexOf("--tools") + 1]).toBe(TOOL_SEARCH_TOOL);
    expect(argv[argv.indexOf("--disallowedTools") + 1]).toBe(DISALLOWED_TOOLS);
    expect(DISALLOWED_TOOLS.split(" ")).toEqual(expect.arrayContaining(["Bash", "Read", "Glob", "Grep", "WebFetch", "WebSearch", "Task"]));
    expect(argv[argv.indexOf("--system-prompt") + 1]).toBe("Persona\n\nGuidance");
    expect(argv).not.toContain("--append-system-prompt");
    expect(argv[argv.indexOf("--mcp-config") + 1]).toBe("/tmp/mcp.json");
    expect(argv).not.toContain("--resume");

    expect(p.getSessionId(deriveConversationKey(messages))).toBe("sess-A");
  });

  test("partial text followed by a CLI error is reported as stopReason error, not end_turn", async () => {
    const failing = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "sess-E" }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Starting… " }] } }),
      JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "sess-E" }),
    ];
    const { spawn } = spawnRecorder(failing);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists });
    const events = await collect(p.stream({ model: "m", system: [], messages: [user("go", 1)], tools: [] }));
    const end = events.at(-1)!;
    expect(end.type).toBe("message_end");
    if (end.type !== "message_end") throw new Error("unreachable");
    expect(end.stopReason).toBe("error");
    expect(end.error).toContain("error_during_execution");
    expect(end.content).toEqual([{ type: "text", text: "Starting… " }]); // partial text is still persisted
  });

  test("second turn of the same conversation resumes the session and sends only the last message", async () => {
    const { spawn, calls } = spawnRecorder(turn);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists });
    const first = [user("hello", 100)];
    await collect(p.stream({ model: "m", system: [], messages: first, tools: [] }));
    const second = [...first, assistant("Hello, sir."), user("and now?", 101)];
    await collect(p.stream({ model: "m", system: [], messages: second, tools: [] }));
    const argv = calls[1];
    expect(argv[argv.indexOf("--resume") + 1]).toBe("sess-A");
    expect(argv[argv.indexOf("-p") + 1]).toBe("and now?");
    expect(argv).not.toContain("--system-prompt");
  });

  test("without a known session, earlier history is rendered into the prompt", async () => {
    const { spawn, calls } = spawnRecorder(turn);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists });
    const messages = [user("hello", 100), assistant("Hello, sir."), user("and now?", 101)];
    await collect(p.stream({ model: "m", system: [], messages, tools: [] }));
    const prompt = calls[0][calls[0].indexOf("-p") + 1];
    expect(prompt).toContain("User: hello");
    expect(prompt).toContain("JARVIS: Hello, sir.");
    expect(prompt.endsWith("and now?")).toBe(true);
  });

  test("explicit conversationKey is honoured for the session map", async () => {
    const { spawn, calls } = spawnRecorder(turn);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists });
    p.setSessionId("conv-main", "sess-Z");
    await collect(p.stream({ model: "m", system: [], messages: [user("x")], tools: [] }, { conversationKey: "conv-main" }));
    expect(calls[0][calls[0].indexOf("--resume") + 1]).toBe("sess-Z");
    expect(p.getSessionId("conv-main")).toBe("sess-A"); // updated from the init event
  });

  test("falls back to result.result when no assistant text streamed", async () => {
    const { spawn } = spawnRecorder([JSON.stringify({ type: "result", subtype: "success", result: "Only here." })]);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists });
    const events = await collect(p.stream({ model: "m", system: [], messages: [user("x")], tools: [] }));
    expect(events[0]).toEqual({ type: "text_delta", text: "Only here." });
    expect(events[1].type === "message_end" && events[1].content).toEqual([{ type: "text", text: "Only here." }]);
  });

  test("non-zero exit with no output → ProviderError kind cli", async () => {
    const { spawn } = spawnRecorder([], { exitCode: 1, stderr: "Not logged in. Run `claude` to authenticate." });
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists });
    await expect(collect(p.stream({ model: "m", system: [], messages: [user("x")], tools: [] }))).rejects.toMatchObject({
      kind: "cli",
      message: expect.stringContaining("Not logged in"),
    });
  });

  test("missing binary → ProviderError kind config; describe() explains", async () => {
    const p = new ClaudeCliProvider({ claudeBin: BIN, fileExists: () => false, spawn: () => fakeProcess([]) });
    expect(p.describe()).toMatchObject({ ready: false });
    expect(p.describe().detail).toContain(BIN);
    await expect(collect(p.stream({ model: "m", system: [], messages: [user("x")], tools: [] }))).rejects.toMatchObject({ kind: "config" });
  });

  test("userMessage carries the <context> block for the CLI prompt", () => {
    const p = new ClaudeCliProvider({ claudeBin: BIN, fileExists: exists });
    const m = p.userMessage("hi", { contextBlock: "now: noon" });
    expect(m.content).toEqual([
      { type: "text", text: "<context>\nnow: noon\n</context>" },
      { type: "text", text: "hi" },
    ]);
    expect(m.text).toBe("hi");
  });
});

describe("ClaudeCliProvider.complete", () => {
  test("parses --output-format json and extracts JSON when a schema is given", async () => {
    const out = JSON.stringify({ type: "result", subtype: "success", result: 'Here you go: {"facts":["likes tea"]}' });
    const { spawn, calls } = spawnRecorder([out]);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists });
    const res = await p.complete({ prompt: "Extract facts", system: "Be terse", jsonSchema: { type: "object" } });
    expect(res.json).toEqual({ facts: ["likes tea"] });
    expect(res.text).toContain("likes tea");
    const argv = calls[0];
    expect(argv[argv.indexOf("--output-format") + 1]).toBe("json");
    expect(argv[argv.indexOf("-p") + 1]).toContain("JSON Schema");
    expect(argv[argv.indexOf("--system-prompt") + 1]).toBe("Be terse");
    expect(argv).not.toContain("--mcp-config");
  });

  test("plain completion returns text; failure surfaces stderr", async () => {
    const ok = spawnRecorder([JSON.stringify({ type: "result", result: "Title: Inbox triage" })]);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn: ok.spawn, fileExists: exists });
    expect(await p.complete({ prompt: "title?" })).toEqual({ text: "Title: Inbox triage" });

    const bad = spawnRecorder([], { exitCode: 2, stderr: "boom" });
    const p2 = new ClaudeCliProvider({ claudeBin: BIN, spawn: bad.spawn, fileExists: exists });
    await expect(p2.complete({ prompt: "x" })).rejects.toMatchObject({ kind: "cli", message: expect.stringContaining("boom") });
  });
});

describe("ClaudeCliProvider token diet", () => {
  const ok = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "sess-T" }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "ToolSearch", input: { query: "crypto" } }], usage: { input_tokens: 3, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 2_400, output_tokens: 9 } } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Done." }], usage: { input_tokens: 4, cache_read_input_tokens: 22_500, cache_creation_input_tokens: 300, output_tokens: 5 } } }),
    JSON.stringify({ type: "result", subtype: "success", result: "Done.", session_id: "sess-T", usage: { input_tokens: 7, output_tokens: 14, cache_read_input_tokens: 42_500, cache_creation_input_tokens: 2_700 } }),
  ];

  test("defers tools via ToolSearch, isolates the owner's Claude Code config, reports the first call's context", async () => {
    const { spawn, calls, envs } = spawnRecorder(ok);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists, mcpConfigPath: "/tmp/mcp.json" });
    const events = await collect(p.stream({ model: "m", system: ["S"], messages: [user("hi")], tools: [] }));
    const argv = calls[0]!;
    expect(argv[argv.indexOf("--tools") + 1]).toBe("ToolSearch");
    expect(argv[argv.indexOf("--settings") + 1]).toBe(CLI_ISOLATION_SETTINGS);
    expect(JSON.parse(CLI_ISOLATION_SETTINGS)).toEqual({ disableAllHooks: true });
    expect(argv).not.toContain("--model"); // the CLI default (owner's settings) unless a turn overrides it
    expect(argv).not.toContain("--autocompact");
    expect(envs[0]!.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    expect(envs[0]!.ENABLE_TOOL_SEARCH).toBe("true");
    const end = events.at(-1)!;
    expect(end.type === "message_end" && end.firstCallContextTokens).toBe(22_403);
    expect(parseCliLine(ok[1]!)).toMatchObject({ kind: "assistant", usage: { inputTokens: 3, cacheReadTokens: 20_000, cacheWriteTokens: 2_400, outputTokens: 9 } });
  });

  test("deferTools:false keeps every schema up front (no built-ins at all); isolation can be turned off", async () => {
    const { spawn, calls, envs } = spawnRecorder(ok);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists, mcpConfigPath: "/tmp/mcp.json", deferTools: false, isolateUserConfig: false });
    await collect(p.stream({ model: "m", system: ["S"], messages: [user("hi")], tools: [] }));
    const argv = calls[0]!;
    expect(argv[argv.indexOf("--tools") + 1]).toBe("");
    expect(argv).not.toContain("--settings");
    expect(envs[0]!.ENABLE_TOOL_SEARCH).toBe(process.env.ENABLE_TOOL_SEARCH);
  });

  test("an explicit env value is never overridden", async () => {
    const prev = process.env.ENABLE_TOOL_SEARCH;
    process.env.ENABLE_TOOL_SEARCH = "false";
    try {
      const { spawn, envs } = spawnRecorder(ok);
      const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists, mcpConfigPath: "/tmp/mcp.json" });
      await collect(p.stream({ model: "m", system: ["S"], messages: [user("hi")], tools: [] }));
      expect(envs[0]!.ENABLE_TOOL_SEARCH).toBe("false");
    } finally {
      if (prev === undefined) delete process.env.ENABLE_TOOL_SEARCH;
      else process.env.ENABLE_TOOL_SEARCH = prev;
    }
  });

  test("per-turn model and autocompact threshold (clamped to the CLI's 100k–1M window)", async () => {
    const { spawn, calls } = spawnRecorder(ok);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists, mcpConfigPath: "/tmp/mcp.json" });
    await collect(p.stream({ model: "m", system: ["S"], messages: [user("hi")], tools: [] }, { model: "claude-sonnet-5-5", autocompactTokens: 120_000 }));
    const argv = calls[0]!;
    expect(argv[argv.indexOf("--model") + 1]).toBe("claude-sonnet-5-5");
    expect(argv[argv.indexOf("--autocompact") + 1]).toBe("120000");
    expect(clampAutocompact(50_000)).toBe(100_000);
    expect(clampAutocompact(5_000_000)).toBe(1_000_000);
    expect(clampAutocompact(0)).toBeUndefined();
    expect(clampAutocompact(undefined)).toBeUndefined();
  });

  test("freshSession never resumes and never replays earlier turns, even with a stored session", async () => {
    const { spawn, calls } = spawnRecorder(ok);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists, mcpConfigPath: "/tmp/mcp.json" });
    p.setSessionId("pulse", "old-pulse-session");
    const history = [user("Pulse check 1", 1), assistant("quiet", 2), user("Pulse check 2", 3)];
    await collect(p.stream({ model: "m", system: ["S"], messages: history, tools: [] }, { conversationKey: "pulse", freshSession: true }));
    expect(calls[0]).not.toContain("--resume");
    expect(calls[0]![calls[0]!.indexOf("-p") + 1]).toBe("Pulse check 2");
    // A normal turn on the same key still resumes the session the fresh turn recorded.
    await collect(p.stream({ model: "m", system: ["S"], messages: history, tools: [] }, { conversationKey: "pulse" }));
    expect(calls[1]![calls[1]!.indexOf("--resume") + 1]).toBe("sess-T");
  });

  test("complete() is tool-less and isolated", async () => {
    const { spawn, calls, envs } = spawnRecorder([JSON.stringify({ type: "result", result: "ok" })]);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists, mcpConfigPath: "/tmp/mcp.json" });
    await p.complete({ prompt: "x" });
    const argv = calls[0]!;
    expect(argv[argv.indexOf("--tools") + 1]).toBe("");
    expect(argv[argv.indexOf("--settings") + 1]).toBe(CLI_ISOLATION_SETTINGS);
    expect(argv).not.toContain("--mcp-config");
    expect(envs[0]!.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
  });
});
