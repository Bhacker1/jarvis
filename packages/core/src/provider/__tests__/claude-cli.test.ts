import { describe, expect, test } from "bun:test";
import type { ProviderStreamEvent, StoredMessage } from "../../types";
import {
  CLAUDE_SESSION_ENV,
  CLI_ISOLATION_SETTINGS,
  ClaudeCliProvider,
  type CliProcess,
  type CliSessionRecord,
  DISALLOWED_TOOLS,
  OPTIONAL_CLI_FLAGS,
  TOOL_SEARCH_TOOL,
  UTILITY_SYSTEM_PROMPT,
  clampAutocompact,
  deriveConversationKey,
  flagsInHelp,
  getCliRateLimit,
  parseCliLine,
  renderHistory,
  setCliRateLimit,
  type SpawnFn,
  stdinUserContent,
  stopReasonFor,
  stripMcpPrefix,
} from "../claude-cli";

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
  const stdins: (string | undefined)[] = [];
  const spawn: SpawnFn = (cmd, o) => {
    calls.push(cmd);
    envs.push(o.env ?? {});
    stdins.push(o.stdin);
    return fakeProcess(lines, opts);
  };
  return { spawn, calls, envs, stdins };
}

/** A spawn whose n-th call plays the n-th script (the last one repeats). */
function spawnSequence(scripts: Array<{ lines: string[]; exitCode?: number; stderr?: string }>) {
  const calls: string[][] = [];
  const spawn: SpawnFn = (cmd) => {
    const script = scripts[Math.min(calls.length, scripts.length - 1)]!;
    calls.push(cmd);
    return fakeProcess(script.lines, script);
  };
  return { spawn, calls };
}

const delta = (text: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }, parent_tool_use_id: null, ...extra });
const messageStart = () => JSON.stringify({ type: "stream_event", event: { type: "message_start", message: {} }, parent_tool_use_id: null });
const flagAfter = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];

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
    expect(events[2]).toEqual({ type: "text_delta", text: "\n\nNothing pending, sir." }); // never "…check. Nothing…" run together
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
    expect(flagAfter(argv, "--model")).toBe("m"); // the request's model, never the owner's own Claude Code default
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

describe("ClaudeCliProvider: model and effort reach the CLI", () => {
  const ok = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "sess-M" }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Done." }] } }),
    JSON.stringify({ type: "result", subtype: "success", result: "Done.", session_id: "sess-M" }),
  ];

  test("the request's model and effort are passed; a per-turn model overrides; the provider's are the fallback", async () => {
    const { spawn, calls } = spawnRecorder(ok);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists, model: "claude-opus-5-5", effort: "medium" });
    await collect(p.stream({ model: "claude-fable-5-2", effort: "high", system: ["S"], messages: [user("hi")], tools: [] }));
    expect(flagAfter(calls[0]!, "--model")).toBe("claude-fable-5-2");
    expect(flagAfter(calls[0]!, "--effort")).toBe("high");

    await collect(p.stream({ model: "claude-fable-5-2", effort: "high", system: ["S"], messages: [user("hi", 2)], tools: [] }, { model: "claude-sonnet-5-5" }));
    expect(flagAfter(calls[1]!, "--model")).toBe("claude-sonnet-5-5");

    await collect(p.stream({ model: "", system: ["S"], messages: [user("hi", 3)], tools: [] }));
    expect(flagAfter(calls[2]!, "--model")).toBe("claude-opus-5-5");
    expect(flagAfter(calls[2]!, "--effort")).toBe("medium");
    expect(p.describe().model).toBe("claude-opus-5-5");
  });

  test("no --effort for a model that rejects it; aliases and the CLI default take it", async () => {
    const { spawn, calls } = spawnRecorder(ok);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists });
    await collect(p.stream({ model: "claude-haiku-4-5", effort: "high", system: [], messages: [user("a", 1)], tools: [] }));
    expect(calls[0]).not.toContain("--effort");
    await collect(p.stream({ model: "claude-haiku-5-5", effort: "low", system: [], messages: [user("b", 2)], tools: [] }));
    expect(flagAfter(calls[1]!, "--effort")).toBe("low");
    await collect(p.stream({ model: "opus", effort: "xhigh", system: [], messages: [user("c", 3)], tools: [] }));
    expect(flagAfter(calls[2]!, "--effort")).toBe("xhigh");
  });

  test("an older CLI gets none of the optional flags", async () => {
    const { spawn, calls } = spawnRecorder(ok);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists, supportedFlags: [] });
    await collect(p.stream({ model: "claude-fable-5-2", effort: "high", system: ["S"], messages: [user("hi")], tools: [] }));
    for (const f of OPTIONAL_CLI_FLAGS) expect(calls[0]).not.toContain(f);
    expect(flagAfter(calls[0]!, "--model")).toBe("claude-fable-5-2");
  });

  test("a changed persona reaches a resumed conversation: the CLI's system-prompt snapshot is off", async () => {
    const { spawn, calls } = spawnRecorder(ok);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists });
    await collect(p.stream({ model: "m", system: ["Persona"], messages: [user("hi")], tools: [] }));
    expect(flagAfter(calls[0]!, "--system-prompt-snapshot")).toBe("off");
    expect(calls[0]).toContain("--include-partial-messages");
  });

  test("flagsInHelp reads the flags a CLI documents; a prompt that starts with a dash cannot become an option", async () => {
    const help = "  --effort <level>   Effort level\n  --include-partial-messages   Include\n  --input-format <format>  Input\n  --effortless  not a flag we use";
    expect([...flagsInHelp(help)].sort()).toEqual(["--effort", "--include-partial-messages", "--input-format"]);
    expect(flagsInHelp("  --effortless")).toEqual(new Set());

    const { spawn, calls } = spawnRecorder(ok);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists });
    await collect(p.stream({ model: "m", system: [], messages: [user("--version")], tools: [] }));
    expect(calls[0]![2]).toBe("\n--version");
  });
});

describe("ClaudeCliProvider: token streaming", () => {
  test("deltas stream as they arrive; the finished block is recorded once and not repeated", async () => {
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "sess-S" }),
      messageStart(),
      delta("Good "),
      delta("evening, "),
      delta("sir."),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Good evening, sir." }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "mcp__jarvis__list_tasks", input: {} }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "[]" }] } }),
      messageStart(),
      delta("Nothing "),
      delta("pending."),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Nothing pending." }] } }),
      JSON.stringify({ type: "result", subtype: "success", result: "Nothing pending.", session_id: "sess-S" }),
    ];
    const { spawn } = spawnRecorder(lines);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists });
    const events = await collect(p.stream({ model: "m", system: [], messages: [user("evening")], tools: [] }));
    // Text after a tool call starts a new paragraph instead of running into the text before it.
    expect(events.map((e) => (e.type === "text_delta" ? e.text : e.type))).toEqual(["Good ", "evening, ", "sir.", "tool_use", "\n\nNothing ", "pending.", "message_end"]);
    const end = events.at(-1)!;
    expect(end.type === "message_end" && end.content).toEqual([
      { type: "text", text: "Good evening, sir." },
      { type: "text", text: "Nothing pending." },
    ]);
  });

  test("deltas cut short are completed from the finished block; a sub-agent's deltas are not the reply", async () => {
    const lines = [
      messageStart(),
      delta("Half a "),
      delta("ignored", { parent_tool_use_id: "toolu_sub" }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Half a sentence." }] } }),
      JSON.stringify({ type: "result", subtype: "success", result: "Half a sentence." }),
    ];
    const { spawn } = spawnRecorder(lines);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists });
    const events = await collect(p.stream({ model: "m", system: [], messages: [user("x")], tools: [] }));
    expect(events.filter((e) => e.type === "text_delta").map((e) => (e.type === "text_delta" ? e.text : ""))).toEqual(["Half a ", "sentence."]);
  });

  test("a retried API message does not double the record; text the CLI died on is still kept", async () => {
    const retried = [
      messageStart(),
      delta("First try"),
      messageStart(),
      delta("Second try."),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Second try." }] } }),
      JSON.stringify({ type: "result", subtype: "success", result: "Second try." }),
    ];
    const a = spawnRecorder(retried);
    const end = (await collect(new ClaudeCliProvider({ claudeBin: BIN, spawn: a.spawn, fileExists: exists }).stream({ model: "m", system: [], messages: [user("x")], tools: [] }))).at(-1)!;
    expect(end.type === "message_end" && end.content).toEqual([{ type: "text", text: "Second try." }]);

    const died = spawnRecorder([messageStart(), delta("Starting to ans")], { exitCode: 143 });
    const end2 = (await collect(new ClaudeCliProvider({ claudeBin: BIN, spawn: died.spawn, fileExists: exists }).stream({ model: "m", system: [], messages: [user("x")], tools: [] }))).at(-1)!;
    expect(end2.type === "message_end" && end2.stopReason).toBe("error");
    expect(end2.type === "message_end" && end2.content).toEqual([{ type: "text", text: "Starting to ans" }]);
  });

  test("thinking summaries pass through; subscription usage is captured", async () => {
    setCliRateLimit(null);
    const lines = [
      JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Checking the calendar." } }, parent_tool_use_id: null }),
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "allowed",
          resetsAt: 1_796_843_400,
          rateLimitType: "five_hour",
          unifiedWindows: { five_hour: { utilization: 0.24, resetsAt: 1_796_843_400, status: "allowed" }, seven_day: { utilization: 0.17, resetsAt: 1_797_084_000, status: "allowed" }, junk: { status: "x" } },
        },
      }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Clear." }] } }),
      JSON.stringify({ type: "result", subtype: "success", result: "Clear." }),
    ];
    const { spawn } = spawnRecorder(lines);
    const events = await collect(new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists }).stream({ model: "m", system: [], messages: [user("x")], tools: [] }));
    expect(events[0]).toEqual({ type: "thinking_delta", text: "Checking the calendar." });
    const limit = getCliRateLimit()!;
    expect(limit.status).toBe("allowed");
    expect(limit.type).toBe("five_hour");
    expect(limit.resetsAt).toBe(1_796_843_400_000); // seconds → ms
    expect(Object.keys(limit.windows)).toEqual(["five_hour", "seven_day"]);
    expect(limit.windows.seven_day).toEqual({ utilization: 0.17, resetsAt: 1_797_084_000_000, status: "allowed" });
  });
});

describe("ClaudeCliProvider: images", () => {
  const ok = [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "A red square." }] } }),
    JSON.stringify({ type: "result", subtype: "success", result: "A red square." }),
  ];
  const png = { mediaType: "image/png", dataBase64: "iVBORw0KGgo=" };

  test("a message with an image goes to the CLI as stream-json on stdin, not as an [image] marker", async () => {
    const { spawn, calls, stdins } = spawnRecorder(ok);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists });
    const msg = p.userMessage("What colour is this?", { images: [png], contextBlock: "now: noon" });
    await collect(p.stream({ model: "m", system: ["S"], messages: [user("earlier", 1), assistant("Yes, sir."), msg], tools: [] }));
    const argv = calls[0]!;
    expect(argv.slice(1, 4)).toEqual(["-p", "--input-format", "stream-json"]);
    expect(argv.join(" ")).not.toContain("What colour");
    const sent = JSON.parse(stdins[0]!.trim());
    expect(sent.type).toBe("user");
    expect(sent.message.role).toBe("user");
    const content = sent.message.content as Array<Record<string, unknown>>;
    expect(content.map((b) => b.type)).toEqual(["text", "text", "image", "text"]);
    expect(String(content[0]!.text)).toContain("User: earlier"); // no session yet: history rides along
    expect(content[1]!.text).toBe("<context>\nnow: noon\n</context>");
    expect(content[2]!.source).toEqual({ type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" });
    expect(content[3]!.text).toBe("What colour is this?");
  });

  test("text-only messages stay on argv; a CLI without --input-format falls back to the marker", async () => {
    const a = spawnRecorder(ok);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn: a.spawn, fileExists: exists });
    await collect(p.stream({ model: "m", system: [], messages: [user("plain")], tools: [] }));
    expect(a.stdins[0]).toBeUndefined();
    expect(a.calls[0]).not.toContain("--input-format");

    const b = spawnRecorder(ok);
    const old = new ClaudeCliProvider({ claudeBin: BIN, spawn: b.spawn, fileExists: exists, supportedFlags: [] });
    await collect(old.stream({ model: "m", system: [], messages: [old.userMessage("see this", { images: [png] })], tools: [] }));
    expect(b.stdins[0]).toBeUndefined();
    expect(b.calls[0]![2]).toContain("[image]");
    expect(stdinUserContent([{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }])).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
      { type: "text", text: "(empty message)" },
    ]);
  });
});

describe("ClaudeCliProvider: sessions survive restarts and heal themselves", () => {
  const turn = (sid: string, text = "Done.") => [
    JSON.stringify({ type: "system", subtype: "init", session_id: sid }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }),
    JSON.stringify({ type: "result", subtype: "success", result: text, session_id: sid }),
  ];
  const stale = {
    lines: [JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, session_id: "gone" })],
    exitCode: 1,
    stderr: "No conversation found with session ID: gone\n",
  };

  function memoryStore(initial: Record<string, CliSessionRecord> = {}) {
    const data = new Map(Object.entries(initial));
    const saves: Array<[string, CliSessionRecord | null]> = [];
    return {
      data,
      saves,
      store: {
        load: (k: string) => data.get(k),
        save: (k: string, r: CliSessionRecord | null) => {
          saves.push([k, r]);
          if (r) data.set(k, r);
          else data.delete(k);
        },
      },
    };
  }

  test("a new provider resumes the stored session and writes the session back", async () => {
    const { store, data } = memoryStore({ main: { id: "sess-old", at: 1_000 } });
    const { spawn, calls } = spawnRecorder(turn("sess-old"));
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists, sessionStore: store, now: () => 5_000 });
    const messages = [user("hello", 1), assistant("Hello, sir."), user("and now?", 3)];
    await collect(p.stream({ model: "m", system: [], messages, tools: [] }, { conversationKey: "main" }));
    expect(flagAfter(calls[0]!, "--resume")).toBe("sess-old");
    expect(calls[0]![2]).toBe("and now?"); // resumed: no history replay
    expect(data.get("main")).toEqual({ id: "sess-old", at: 5_000 });
  });

  test("a session idle past the limit is not resumed: the turn starts fresh with recent history", async () => {
    const { store, data } = memoryStore({ main: { id: "sess-old", at: 0 } });
    let now = 7 * 3_600_000;
    const { spawn, calls } = spawnRecorder(turn("sess-new"));
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists, sessionStore: store, sessionMaxIdleMs: 6 * 3_600_000, now: () => now });
    const messages = [user("hello", 1), assistant("Hello, sir."), user("and now?", 3)];
    await collect(p.stream({ model: "m", system: [], messages, tools: [] }, { conversationKey: "main" }));
    expect(calls[0]).not.toContain("--resume");
    expect(calls[0]![2]).toContain("JARVIS: Hello, sir.");
    expect(data.get("main")?.id).toBe("sess-new");
    // Within the window the new session is resumed.
    now += 3_600_000;
    await collect(p.stream({ model: "m", system: [], messages: [...messages, assistant("Now."), user("next", 5)], tools: [] }, { conversationKey: "main" }));
    expect(flagAfter(calls[1]!, "--resume")).toBe("sess-new");
  });

  test("a session the CLI no longer has is retried once as a fresh session, in the same turn", async () => {
    const { store, data } = memoryStore({ main: { id: "gone", at: 1 } });
    const { spawn, calls } = spawnSequence([stale, { lines: turn("sess-fresh", "Recovered.") }]);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists, sessionStore: store });
    const messages = [user("hello", 1), assistant("Hello, sir."), user("and now?", 3)];
    const events = await collect(p.stream({ model: "m", system: [], messages, tools: [] }, { conversationKey: "main" }));
    expect(calls).toHaveLength(2);
    expect(flagAfter(calls[0]!, "--resume")).toBe("gone");
    expect(calls[1]).not.toContain("--resume");
    expect(calls[1]![2]).toContain("User: hello"); // history is replayed for the new session
    expect(events.map((e) => e.type)).toEqual(["text_delta", "message_end"]);
    expect(data.get("main")?.id).toBe("sess-fresh");
  });

  test("a failed resume that is not about the session is reported, and the session is kept", async () => {
    const { store, data } = memoryStore({ main: { id: "sess-ok", at: 1 } });
    const { spawn, calls } = spawnSequence([{ lines: [], exitCode: 1, stderr: "API Error: 529 overloaded" }]);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists, sessionStore: store });
    await expect(collect(p.stream({ model: "m", system: [], messages: [user("x")], tools: [] }, { conversationKey: "main" }))).rejects.toMatchObject({ kind: "cli", message: expect.stringContaining("529") });
    expect(calls).toHaveLength(1);
    expect(data.get("main")?.id).toBe("sess-ok");
  });

  test("the child never inherits a parent Claude Code session's identity", async () => {
    const saved: Record<string, string | undefined> = {};
    for (const k of CLAUDE_SESSION_ENV) {
      saved[k] = process.env[k];
      process.env[k] = "leak";
    }
    const prevToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "kept";
    try {
      const { spawn, envs } = spawnRecorder(turn("s"));
      const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists });
      await collect(p.stream({ model: "m", system: [], messages: [user("x")], tools: [] }));
      await p.complete({ prompt: "x" });
      for (const env of envs) {
        for (const k of CLAUDE_SESSION_ENV) expect(env[k]).toBeUndefined();
        expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("kept");
      }
    } finally {
      for (const k of CLAUDE_SESSION_ENV) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      if (prevToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = prevToken;
    }
  });
});

describe("ClaudeCliProvider.complete: lean utility calls", () => {
  const out = [JSON.stringify({ type: "result", result: "ok" })];

  test("runs on the fast model at low effort, with a short system prompt and no saved session", async () => {
    const { spawn, calls } = spawnRecorder(out);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists, model: "claude-fable-5-2", fastModel: "claude-haiku-5-5" });
    await p.complete({ prompt: "Summarise." });
    const argv = calls[0]!;
    expect(flagAfter(argv, "--model")).toBe("claude-haiku-5-5");
    expect(flagAfter(argv, "--effort")).toBe("low");
    expect(flagAfter(argv, "--system-prompt")).toBe(UTILITY_SYSTEM_PROMPT);
    expect(argv).toContain("--no-session-persistence");
  });

  test("an explicit model, effort and system prompt win; Haiku 4.5 gets no --effort", async () => {
    const { spawn, calls } = spawnRecorder(out);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists, fastModel: "claude-haiku-5-5" });
    await p.complete({ prompt: "Draft.", model: "claude-opus-5-5", effort: "medium", system: "Be terse" });
    expect(flagAfter(calls[0]!, "--model")).toBe("claude-opus-5-5");
    expect(flagAfter(calls[0]!, "--effort")).toBe("medium");
    expect(flagAfter(calls[0]!, "--system-prompt")).toBe("Be terse");
    await p.complete({ prompt: "Ack.", model: "claude-haiku-4-5" });
    expect(calls[1]).not.toContain("--effort");
  });
});

describe("context block wrapping", () => {
  test("an already wrapped block is not wrapped again; stripping tolerates the doubly wrapped rows older builds stored", () => {
    const p = new ClaudeCliProvider({ claudeBin: BIN, fileExists: exists });
    const wrapped = "<context>\nnow: noon\n</context>";
    expect((p.userMessage("hi", { contextBlock: wrapped }).content as { text: string }[])[0]!.text).toBe(wrapped);
    const legacy: StoredMessage = { role: "user", content: [{ type: "text", text: `<context>\n${wrapped}\n</context>` }, { type: "text", text: "hello" }], text: "hello", createdAt: 1 };
    expect(renderHistory([legacy])).toBe("User: hello");
  });

  test("an image in a format the API rejects stays a marker instead of failing the turn", async () => {
    const { spawn, calls, stdins } = spawnRecorder([JSON.stringify({ type: "result", subtype: "success", result: "ok" })]);
    const p = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists });
    await collect(p.stream({ model: "m", system: [], messages: [p.userMessage("look", { images: [{ mediaType: "image/heic", dataBase64: "AAAA" }] })], tools: [] }));
    expect(stdins[0]).toBeUndefined();
    expect(calls[0]![2]).toContain("[image]");
    const jpg = new ClaudeCliProvider({ claudeBin: BIN, spawn, fileExists: exists });
    await collect(jpg.stream({ model: "m", system: [], messages: [jpg.userMessage("look", { images: [{ mediaType: "image/jpg", dataBase64: "AAAA" }] })], tools: [] }));
    expect(JSON.parse(stdins[1]!).message.content[0].source.media_type).toBe("image/jpeg");
  });
});
