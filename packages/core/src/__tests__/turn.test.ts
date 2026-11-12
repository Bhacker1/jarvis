import { describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import { runTurn, type HostToolContext, type RunTurnOptions } from "../agent/turn";
import { InMemoryApprovalBroker } from "../approvals";
import { ProviderError } from "../provider/errors";
import { MockProvider } from "../provider/mock";
import { ToolRegistry } from "../registry";
import type { ProviderStreamEvent, ProviderTurnRequest, Tool, ToolCallRecord, TurnContext, TurnEvent } from "../types";

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------
const context: TurnContext = {
  nowIso: "2026-10-01T09:00:00.000Z",
  timezone: "America/New_York",
  channel: "web",
  channelCapabilities: { markdown: "light", maxLength: 100_000, images: true, inbound: true },
  userAddress: "sir",
  profileSummary: "",
  memories: [],
  activeProtocols: [],
  pendingApprovals: [],
};

const hostCtx: HostToolContext = {
  getSecret: () => null,
  getSetting: (_k, fb) => fb,
  setSetting: () => {},
  dataDir: "/tmp/jarvis-test",
  emit: () => {},
  log: () => {},
};

function makeTools(calls: { name: string; input: unknown }[]) {
  const registry = new ToolRegistry();
  const weather: Tool = {
    name: "weather",
    description: "Current weather for a city.",
    inputSchema: z.object({ city: z.string().describe("City name") }),
    risk: "read",
    run: async (_ctx, input: { city: string }) => {
      calls.push({ name: "weather", input });
      await new Promise((r) => setTimeout(r, 5));
      return { content: [{ type: "text", text: `${input.city}: 18°C, clear` }], summary: `${input.city} 18°C` };
    },
  };
  const stocks: Tool = {
    name: "stocks",
    description: "Latest quote for a ticker.",
    inputSchema: z.object({ symbol: z.string() }),
    risk: "read",
    run: async (_ctx, input: { symbol: string }) => {
      calls.push({ name: "stocks", input });
      return { content: [{ type: "json", value: { symbol: input.symbol, price: 101.5 } }] };
    },
  };
  const send: Tool = {
    name: "gmail_send",
    description: "Send an email.",
    inputSchema: z.object({ to: z.string(), subject: z.string(), body: z.string() }),
    risk: "send",
    run: async (_ctx, input: { to: string }) => {
      calls.push({ name: "gmail_send", input });
      return { content: [{ type: "text", text: `sent to ${input.to}` }], summary: `Sent to ${input.to}` };
    },
  };
  const shell: Tool = {
    name: "run_command",
    description: "Run a shell command.",
    inputSchema: z.object({ command: z.string() }),
    risk: "shell",
    run: async (_ctx, input: { command: string }) => {
      calls.push({ name: "run_command", input });
      return { content: [{ type: "text", text: `ran ${input.command}` }] };
    },
  };
  const combo: Tool = {
    name: "combo",
    description: "Calls weather through ctx.callTool.",
    inputSchema: z.object({ city: z.string() }),
    risk: "read",
    run: async (ctx, input: { city: string }) => {
      calls.push({ name: "combo", input });
      const inner = await ctx.callTool("weather", { city: input.city });
      return { content: [{ type: "text", text: `combo→${inner.content[0]!.type === "text" ? inner.content[0]!.text : ""}` }] };
    },
  };
  const slow: Tool = {
    name: "slow",
    description: "Never finishes.",
    inputSchema: z.object({}),
    risk: "read",
    run: (ctx) =>
      new Promise((resolve) => {
        ctx.signal?.addEventListener("abort", () => resolve({ content: [{ type: "text", text: "aborted" }] }));
      }),
  };
  const thrower: Tool = {
    name: "thrower",
    description: "Throws.",
    inputSchema: z.object({}),
    risk: "read",
    run: async () => {
      throw new Error("boom");
    },
  };
  registry.registerConnector({ id: "weather", name: "Weather", guidance: "Prefer metric." }, [weather]);
  registry.register(stocks).register(send).register(shell).register(combo).register(slow).register(thrower);
  return registry;
}

function harness(provider: MockProvider, extra: Partial<RunTurnOptions> = {}) {
  const calls: { name: string; input: unknown }[] = [];
  const events: TurnEvent[] = [];
  const audit: ToolCallRecord[] = [];
  const approvals = new InMemoryApprovalBroker();
  const opts: RunTurnOptions = {
    conversation: { id: "main", messages: [] },
    input: { text: "hello" },
    tools: makeTools(calls),
    provider,
    model: "mock-1",
    context,
    approvals,
    toolContext: hostCtx,
    onEvent: (e) => events.push(e),
    audit: (r) => {
      audit.push(r);
    },
    ...extra,
  };
  return { opts, calls, events, audit, approvals };
}

const types = (events: TurnEvent[]) => events.map((e) => e.type);
const toolResultBlocks = (msg: { content: unknown }) => msg.content as { type: string; tool_use_id: string; is_error?: boolean; content: { type: string; text?: string }[] }[];

// ---------------------------------------------------------------------------
// (a) plain text
// ---------------------------------------------------------------------------
describe("runTurn", () => {
  test("(a) plain text turn: system blocks, context block, persisted messages, events", async () => {
    const provider = new MockProvider({ script: [{ text: "Good morning, sir. All systems nominal." }] });
    const h = harness(provider);
    const res = await runTurn(h.opts);

    expect(res.status).toBe("succeeded");
    expect(res.text).toBe("Good morning, sir. All systems nominal.");
    expect(res.iterations).toBe(0);
    expect(res.toolCalls).toHaveLength(0);
    expect(res.messagesToPersist.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(res.messagesToPersist[1]!.provider).toBe("mock");
    expect(res.messagesToPersist[1]!.model).toBe("mock-1");
    expect(res.usage.outputTokens).toBeGreaterThan(0);

    // provider request shape
    const req = provider.requests[0]!;
    expect(req.system.length).toBeGreaterThanOrEqual(2);
    expect(req.system[0]).toContain("JARVIS");
    expect(req.system[req.system.length - 1]).toContain("Prefer metric."); // connector guidance block
    expect(req.tools.map((t) => t.name)).toEqual(["combo", "gmail_send", "run_command", "slow", "stocks", "thrower", "weather"]);
    const userBlocks = req.messages[0]!.content as { type: string; text: string }[];
    expect(userBlocks[0]!.text.startsWith("<context>")).toBe(true);
    expect(userBlocks[0]!.text).toContain("channel: web");
    expect(userBlocks[1]!.text).toBe("hello");

    // events
    expect(types(h.events)[0]).toBe("turn_start");
    expect(types(h.events)).toContain("text_delta");
    expect(types(h.events)).toContain("usage");
    expect(types(h.events).slice(-2)).toEqual(["assistant_message", "turn_end"]);
    expect(h.events.filter((e) => e.type === "turn_end")).toHaveLength(1);
    expect(h.events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join("")).toBe(res.text);
  });

  // -------------------------------------------------------------------------
  // (b) two parallel tool calls → ONE tool_results message
  // -------------------------------------------------------------------------
  test("(b) two parallel tool calls return in one user message, then the model finishes", async () => {
    const provider = new MockProvider({
      script: [
        {
          text: "Checking.",
          toolUses: [
            { id: "tu_w", name: "weather", input: { city: "Old Saybrook" } },
            { id: "tu_s", name: "stocks", input: { symbol: "AAPL" } },
          ],
        },
        { text: "18°C and clear; AAPL at 101.50." },
      ],
    });
    const h = harness(provider);
    const res = await runTurn(h.opts);

    expect(res.status).toBe("succeeded");
    expect(res.text).toBe("18°C and clear; AAPL at 101.50.");
    expect(res.textSegments).toEqual(["Checking.", "18°C and clear; AAPL at 101.50."]);
    expect(res.iterations).toBe(1);
    expect(h.calls.map((c) => c.name).sort()).toEqual(["stocks", "weather"]);

    // persisted: user, assistant(tool_use), user(tool_results), assistant
    expect(res.messagesToPersist.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    const results = toolResultBlocks(res.messagesToPersist[2]!);
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.tool_use_id)).toEqual(["tu_w", "tu_s"]); // same order as tool_use blocks
    expect(results.every((r) => r.type === "tool_result" && !r.is_error)).toBe(true);
    expect(results[0]!.content[0]!.text).toBe("Old Saybrook: 18°C, clear");
    expect(results[1]!.content[0]!.text).toBe('{"symbol":"AAPL","price":101.5}');

    // the second provider request contains all 3 messages so far
    expect(provider.requests[1]!.messages).toHaveLength(3);

    // audit
    expect(h.audit).toHaveLength(2);
    expect(h.audit.find((a) => a.toolName === "weather")).toMatchObject({ decision: "auto", isError: false, connectorId: "weather", outputSummary: "Old Saybrook 18°C" });
    expect(h.audit[0]!.actor).toEqual({ kind: "agent", conversationId: "main", turnId: res.turnId });

    // events: two tool_use_start, two tool_result
    expect(h.events.filter((e) => e.type === "tool_use_start")).toHaveLength(2);
    expect(h.events.filter((e) => e.type === "tool_result")).toHaveLength(2);
  });

  // -------------------------------------------------------------------------
  // (c) ask policy → approval → approved → runs
  // -------------------------------------------------------------------------
  test("(c) send-risk tool waits for approval; broker.resolve(code) lets it run", async () => {
    const provider = new MockProvider({
      script: [
        { toolUses: [{ id: "tu_mail", name: "gmail_send", input: { to: "jen@example.com", subject: "Hi", body: "…" } }] },
        { text: "Sent." },
      ],
    });
    const h = harness(provider);

    // Approve as soon as the approval_required event fires (simulates "approve 7K2F" on Telegram).
    h.opts.onEvent = (e) => {
      h.events.push(e);
      if (e.type === "approval_required") {
        expect(e.approval.status).toBe("pending");
        expect(e.approval.toolName).toBe("gmail_send");
        expect(e.approval.risk).toBe("send");
        expect(e.approval.effect).toContain("to=jen@example.com");
        expect(e.approval.code).toHaveLength(4);
        setTimeout(() => void h.approvals.resolve(e.approval.code, "approved", "telegram"), 5);
      }
    };

    const res = await runTurn(h.opts);
    expect(res.status).toBe("succeeded");
    expect(res.text).toBe("Sent.");
    expect(h.calls).toEqual([{ name: "gmail_send", input: { to: "jen@example.com", subject: "Hi", body: "…" } }]);

    const results = toolResultBlocks(res.messagesToPersist[2]!);
    expect(results[0]!.is_error).toBeUndefined();
    expect(results[0]!.content[0]!.text).toBe("sent to jen@example.com");

    const seq = types(h.events);
    expect(seq.indexOf("approval_required")).toBeLessThan(seq.indexOf("approval_resolved"));
    expect(seq.indexOf("approval_resolved")).toBeLessThan(seq.indexOf("tool_result"));
    expect(h.events.find((e) => e.type === "approval_resolved")).toMatchObject({ status: "approved" });

    expect(h.audit[0]).toMatchObject({ toolName: "gmail_send", decision: "approved", isError: false });
    expect(h.audit[0]!.approvalId).toBeTruthy();
    expect(h.approvals.get(h.audit[0]!.approvalId!)?.resolvedVia).toBe("telegram");
  });

  // -------------------------------------------------------------------------
  // (d) denied → is_error result, model sees it
  // -------------------------------------------------------------------------
  test("(d) denied approval → is_error tool_result that the model receives", async () => {
    const provider = new MockProvider({
      script: [
        { toolUses: [{ id: "tu_mail", name: "gmail_send", input: { to: "jen@example.com", subject: "Hi", body: "…" } }] },
        (req) => {
          // The model sees the denial in the last user message.
          const last = req.messages[req.messages.length - 1]!;
          const blocks = toolResultBlocks(last);
          expect(blocks[0]!.is_error).toBe(true);
          expect(blocks[0]!.content[0]!.text).toContain("Declined by the user");
          return { text: "Understood. I'll leave it in drafts." };
        },
      ],
    });
    const h = harness(provider);
    h.opts.onEvent = (e) => {
      h.events.push(e);
      if (e.type === "approval_required") setTimeout(() => void h.approvals.resolve(e.approval.id, "denied", "web"), 5);
    };
    const res = await runTurn(h.opts);
    expect(res.status).toBe("succeeded");
    expect(res.text).toBe("Understood. I'll leave it in drafts.");
    expect(h.calls).toHaveLength(0); // never ran
    expect(h.audit[0]).toMatchObject({ toolName: "gmail_send", decision: "denied", isError: true });
    expect(h.events.find((e) => e.type === "approval_resolved")).toMatchObject({ status: "denied" });
    expect(provider.requests).toHaveLength(2);
  });

  test("(d2) approval timeout → expired error result; deny policy → immediate error result", async () => {
    const provider = new MockProvider({
      script: [
        {
          toolUses: [
            { id: "tu_mail", name: "gmail_send", input: { to: "a@b.c", subject: "s", body: "b" } },
            { id: "tu_sh", name: "run_command", input: { command: "rm -rf /" } },
          ],
        },
        { text: "Nothing was done." },
      ],
    });
    const h = harness(provider, { policy: { approvalTimeoutMs: 20, overrides: { run_command: "deny" } } });
    const res = await runTurn(h.opts);
    expect(res.status).toBe("succeeded");
    expect(h.calls).toHaveLength(0);
    const blocks = toolResultBlocks(res.messagesToPersist[2]!);
    expect(blocks[0]!.is_error).toBe(true);
    expect(blocks[0]!.content[0]!.text).toContain("timed out");
    expect(blocks[1]!.is_error).toBe(true);
    expect(blocks[1]!.content[0]!.text).toContain("disabled by policy");
    // audit is in completion order: the deny-policy call finishes first, the timed-out approval later
    expect(h.audit.map((a) => a.decision)).toEqual(["deny", "denied"]);
    // the deny-policy tool never created an approval
    expect(h.audit[0]!.approvalId).toBeNull();
    expect(h.audit[1]!.approvalId).toBeTruthy();
    expect(h.events.filter((e) => e.type === "approval_required")).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // (e) refusal → no tools run
  // -------------------------------------------------------------------------
  test("(e) refusal stop reason → status refused, tools never executed", async () => {
    const provider = new MockProvider({
      script: [
        {
          text: "I can't help with that.",
          toolUses: [{ id: "tu_x", name: "weather", input: { city: "X" } }],
          stopReason: "refusal",
          refusal: { category: "safety", explanation: "policy" },
        },
        { text: "should never be requested" },
      ],
    });
    const h = harness(provider);
    const res = await runTurn(h.opts);
    expect(res.status).toBe("refused");
    expect(res.refusal).toEqual({ category: "safety", explanation: "policy" });
    expect(res.text).toBe("I can't help with that.");
    expect(h.calls).toHaveLength(0);
    expect(h.audit).toHaveLength(0);
    expect(provider.requests).toHaveLength(1);
    expect(h.events.at(-1)).toEqual({ type: "turn_end", status: "refused" });
    expect(h.events.some((e) => e.type === "tool_result")).toBe(false);
    // the refused tool_use is closed with an error tool_result so the transcript stays valid
    expect(res.messagesToPersist.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });

  // -------------------------------------------------------------------------
  // (f) iteration cap
  // -------------------------------------------------------------------------
  test("(f) iteration cap stops the loop with a failed status and a valid transcript", async () => {
    let n = 0;
    const provider = new MockProvider({
      script: [() => ({ toolUses: [{ id: `tu_${n++}`, name: "weather", input: { city: "Loop" } }] })],
      loopLast: true,
    });
    const h = harness(provider, { maxIterations: 3 });
    const res = await runTurn(h.opts);
    expect(res.status).toBe("failed");
    expect(res.error).toContain("maximum of 3 tool iterations");
    expect(res.iterations).toBe(3);
    expect(h.calls).toHaveLength(3); // 3 real executions, the 4th round is refused
    expect(provider.requests).toHaveLength(4);
    // last persisted message is a tool_result (so the transcript is replayable)
    const last = res.messagesToPersist.at(-1)!;
    expect(last.role).toBe("user");
    const blocks = toolResultBlocks(last);
    expect(blocks[0]!.is_error).toBe(true);
    expect(blocks[0]!.content[0]!.text).toContain("Not executed");
    expect(h.events.filter((e) => e.type === "error")).toHaveLength(1);
    expect(h.events.at(-1)).toEqual({ type: "turn_end", status: "failed" });
  });

  // -------------------------------------------------------------------------
  // (g) provider executes tools itself
  // -------------------------------------------------------------------------
  test("(g) executesToolsItself: tool_use events are surfaced but nothing runs locally", async () => {
    const provider = new MockProvider({
      executesToolsItself: true,
      script: [{ text: "Done, via the CLI.", toolUses: [{ id: "tu_cli", name: "weather", input: { city: "Nowhere" } }], stopReason: "end_turn" }],
    });
    const h = harness(provider);
    const res = await runTurn(h.opts);
    expect(res.status).toBe("succeeded");
    expect(res.text).toBe("Done, via the CLI.");
    expect(h.calls).toHaveLength(0);
    expect(h.audit).toHaveLength(0);
    expect(h.events.filter((e) => e.type === "tool_use_start")).toHaveLength(1);
    expect(h.events.filter((e) => e.type === "tool_result")).toHaveLength(0);
    expect(provider.requests).toHaveLength(1);
    expect(res.messagesToPersist.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  // -------------------------------------------------------------------------
  // extras
  // -------------------------------------------------------------------------
  test("shell tool: allowlisted command runs automatically, others ask", async () => {
    const provider = new MockProvider({
      script: [
        {
          toolUses: [
            { id: "tu_ls", name: "run_command", input: { command: "ls -la" } },
            { id: "tu_rm", name: "run_command", input: { command: "rm -rf /tmp/x" } },
          ],
        },
        { text: "ok" },
      ],
    });
    const h = harness(provider, { policy: { shellAllowlist: ["^(ls|pwd)\\b"], approvalTimeoutMs: 20 } });
    const res = await runTurn(h.opts);
    expect(res.status).toBe("succeeded");
    expect(h.calls).toEqual([{ name: "run_command", input: { command: "ls -la" } }]);
    expect(h.audit.map((a) => [a.decision, a.isError])).toEqual([
      ["auto", false],
      ["denied", true],
    ]);
  });

  test("invalid tool input and unknown tools become error results without executing", async () => {
    const provider = new MockProvider({
      script: [
        {
          toolUses: [
            { id: "tu_bad", name: "weather", input: { town: "x" } },
            { id: "tu_unknown", name: "teleport", input: {} },
            { id: "tu_throw", name: "thrower", input: {} },
          ],
        },
        { text: "ok" },
      ],
    });
    const h = harness(provider);
    const res = await runTurn(h.opts);
    expect(res.status).toBe("succeeded");
    expect(h.calls).toHaveLength(0);
    const blocks = toolResultBlocks(res.messagesToPersist[2]!);
    expect(blocks.map((b) => b.is_error)).toEqual([true, true, true]);
    expect(blocks[0]!.content[0]!.text).toContain("Invalid input for weather");
    expect(blocks[0]!.content[0]!.text).toContain("city");
    expect(blocks[1]!.content[0]!.text).toContain('Unknown tool "teleport"');
    expect(blocks[2]!.content[0]!.text).toContain("boom");
  });

  test("nested ctx.callTool goes through policy and audit", async () => {
    const provider = new MockProvider({
      script: [{ toolUses: [{ id: "tu_c", name: "combo", input: { city: "Essex" } }] }, { text: "ok" }],
    });
    const h = harness(provider);
    const res = await runTurn(h.opts);
    expect(res.status).toBe("succeeded");
    expect(h.calls.map((c) => c.name)).toEqual(["combo", "weather"]);
    expect(h.audit.map((a) => a.toolName).sort()).toEqual(["combo", "weather"]);
    const blocks = toolResultBlocks(res.messagesToPersist[2]!);
    expect(blocks[0]!.content[0]!.text).toBe("combo→Essex: 18°C, clear");
  });

  test("max_tokens: retried once with a doubled budget, then fails", async () => {
    const provider = new MockProvider({
      script: [
        { text: "partial…", stopReason: "max_tokens" },
        { text: "still partial…", stopReason: "max_tokens" },
      ],
    });
    const h = harness(provider, { maxTokens: 1000 });
    const res = await runTurn(h.opts);
    expect(res.status).toBe("failed");
    expect(res.error).toContain("exceeded the output limit");
    expect(provider.requests.map((r) => r.maxTokens)).toEqual([1000, 2000]);
    // the first partial was dropped; only the final partial is persisted
    expect(res.messagesToPersist.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(res.text).toBe("still partial…");
  });

  test("max_tokens twice with a truncated tool_use → a tool_result is still persisted (transcript stays valid)", async () => {
    const tu = { id: "tu_trunc", name: "write_file", input: { path: "/tmp/x", content: "…" } };
    const provider = new MockProvider({
      script: [
        { text: "p1", toolUses: [tu], stopReason: "max_tokens" },
        { text: "p2", toolUses: [tu], stopReason: "max_tokens" },
      ],
    });
    const h = harness(provider, { maxTokens: 1000 });
    const res = await runTurn(h.opts);
    expect(res.status).toBe("failed");
    expect(h.calls).toEqual([]); // nothing executed
    expect(res.messagesToPersist.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    const blocks = toolResultBlocks(res.messagesToPersist[2]!);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.tool_use_id).toBe("tu_trunc");
    expect(blocks[0]!.is_error).toBe(true);
  });

  test("refusal with tool_use blocks → tools never run, but a tool_result closes the round", async () => {
    const provider = new MockProvider({
      script: [{ text: "no", toolUses: [{ id: "tu_r", name: "gmail_send", input: { to: "a@b.c", subject: "s", body: "b" } }], stopReason: "refusal" }],
    });
    const h = harness(provider);
    const res = await runTurn(h.opts);
    expect(res.status).toBe("refused");
    expect(h.calls).toEqual([]);
    expect(res.messagesToPersist.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(toolResultBlocks(res.messagesToPersist[2]!)[0]!.tool_use_id).toBe("tu_r");
  });

  test("provider stop reasons error / max_turns → failed with the provider's reason", async () => {
    const provider = new MockProvider({ script: [{ text: "partial", stopReason: "error" }] });
    const h = harness(provider);
    const res = await runTurn(h.opts);
    expect(res.status).toBe("failed");
    expect(res.error).toContain("Provider error");
    const res2 = await runTurn(harness(new MockProvider({ script: [{ text: "t", stopReason: "max_turns" }] })).opts);
    expect(res2.status).toBe("failed");
    expect(res2.error).toContain("turn limit");
  });

  test("a hidden tool passed in a plain Tool[] (host-filtered, e.g. pulse stay_quiet) is offered to the model", async () => {
    const quiet: Tool = { name: "stay_quiet", description: "q", inputSchema: z.object({}), risk: "read", hidden: true, run: async () => ({ content: [] }) };
    const provider = new MockProvider({ script: [{ text: "ok" }] });
    const h = harness(provider, { tools: [quiet] });
    await runTurn(h.opts);
    expect(provider.requests[0]!.tools.map((t) => t.name)).toEqual(["stay_quiet"]);
    // …but through a shared registry `hidden` still hides it from the main agent
    const reg = new ToolRegistry().register(quiet);
    const provider2 = new MockProvider({ script: [{ text: "ok" }] });
    await runTurn(harness(provider2, { tools: reg }).opts);
    expect(provider2.requests[0]!.tools.map((t) => t.name)).toEqual([]);
  });

  test("max_tokens: the retry succeeds", async () => {
    const provider = new MockProvider({ script: [{ text: "partial…", stopReason: "max_tokens" }, { text: "Complete answer." }] });
    const h = harness(provider, { maxTokens: 40_000 });
    const res = await runTurn(h.opts);
    expect(res.status).toBe("succeeded");
    expect(res.text).toBe("Complete answer.");
    expect(provider.requests.map((r) => r.maxTokens)).toEqual([40_000, 64_000]); // capped
    expect(res.messagesToPersist).toHaveLength(2);
  });

  test("max_tokens: the retry budget is per round, and the enlarged budget carries forward", async () => {
    const provider = new MockProvider({
      script: [
        { text: "p1", stopReason: "max_tokens" },
        { text: "checking", toolUses: [{ id: "tu_w", name: "weather", input: { city: "Essex" } }] },
        { text: "p2", stopReason: "max_tokens" }, // a later round may hit the limit once more
        { text: "Done." },
      ],
    });
    const h = harness(provider, { maxTokens: 1000 });
    const res = await runTurn(h.opts);
    expect(res.status).toBe("succeeded");
    expect(res.text).toBe("Done.");
    expect(provider.requests.map((r) => r.maxTokens)).toEqual([1000, 2000, 2000, 4000]);
  });

  test("pause_turn: assistant content is appended and the loop continues", async () => {
    const provider = new MockProvider({ script: [{ text: "Searching…", stopReason: "pause_turn" }, { text: "Found it." }] });
    const h = harness(provider);
    const res = await runTurn(h.opts);
    expect(res.status).toBe("succeeded");
    expect(res.text).toBe("Found it.");
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]!.messages).toHaveLength(2); // user + paused assistant
    expect(res.messagesToPersist.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
  });

  test("provider error → failed with message; abort → cancelled", async () => {
    const failing = new MockProvider({ script: [{ throwError: new Error("401 invalid x-api-key") }] });
    const h1 = harness(failing);
    const r1 = await runTurn(h1.opts);
    expect(r1.status).toBe("failed");
    expect(r1.error).toContain("401 invalid x-api-key");
    expect(h1.events.at(-1)).toEqual({ type: "turn_end", status: "failed" });

    const ac = new AbortController();
    const slowProvider = new MockProvider({ script: [{ text: "x".repeat(200), chunkSize: 10, delayMs: 5 }] });
    const h2 = harness(slowProvider, { signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    const r2 = await runTurn(h2.opts);
    expect(r2.status).toBe("cancelled");
    expect(h2.events.at(-1)).toEqual({ type: "turn_end", status: "cancelled" });
  });

  test("retryable provider error before any output → retried once, then succeeds", async () => {
    const transient = new ProviderError({ kind: "rate_limit", message: "429 overloaded", retryable: true, status: 429 });
    const provider = new MockProvider({ script: [{ throwError: transient }, { text: "Recovered, sir." }] });
    const h = harness(provider, { providerRetryDelayMs: 0 });
    const res = await runTurn(h.opts);
    expect(res.status).toBe("succeeded");
    expect(res.text).toBe("Recovered, sir.");
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]!.messages).toEqual(provider.requests[0]!.messages);
    expect(types(h.events).filter((t) => t === "error")).toHaveLength(0);
    expect(res.messagesToPersist.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  test("retryable provider error is retried only once per turn", async () => {
    const transient = () => new ProviderError({ kind: "api", message: "529 overloaded", retryable: true, status: 529 });
    const provider = new MockProvider({ script: [{ throwError: transient() }, { throwError: transient() }, { text: "never" }] });
    const h = harness(provider, { providerRetryDelayMs: 0 });
    const res = await runTurn(h.opts);
    expect(res.status).toBe("failed");
    expect(res.error).toContain("529 overloaded");
    expect(provider.requests).toHaveLength(2);
  });

  test("non-retryable provider error is not retried", async () => {
    const provider = new MockProvider({ script: [{ throwError: new ProviderError({ kind: "auth", message: "401 invalid x-api-key" }) }, { text: "never" }] });
    const h = harness(provider, { providerRetryDelayMs: 0 });
    const res = await runTurn(h.opts);
    expect(res.status).toBe("failed");
    expect(provider.requests).toHaveLength(1);
  });

  test("retryable provider error after output was emitted → not retried", async () => {
    class MidStreamFailure extends MockProvider {
      attempts = 0;
      override async *stream(req: ProviderTurnRequest): AsyncGenerator<ProviderStreamEvent> {
        this.attempts++;
        if (this.attempts === 1) {
          yield { type: "text_delta", text: "Partial ans" };
          throw new ProviderError({ kind: "connection", message: "socket hang up", retryable: true });
        }
        yield* super.stream(req);
      }
    }
    const provider = new MidStreamFailure({ script: [{ text: "never" }] });
    const h = harness(provider, { providerRetryDelayMs: 0 });
    const res = await runTurn(h.opts);
    expect(res.status).toBe("failed");
    expect(res.error).toContain("socket hang up");
    expect(provider.attempts).toBe(1);
  });

  test("cancellation while waiting for an approval → cancelled, tool not run", async () => {
    const ac = new AbortController();
    const provider = new MockProvider({ script: [{ toolUses: [{ id: "tu_mail", name: "gmail_send", input: { to: "a@b.c", subject: "s", body: "b" } }] }] });
    const h = harness(provider, { signal: ac.signal });
    h.opts.onEvent = (e) => {
      h.events.push(e);
      if (e.type === "approval_required") setTimeout(() => ac.abort(), 5);
    };
    const res = await runTurn(h.opts);
    expect(res.status).toBe("cancelled");
    expect(h.calls).toHaveLength(0);
    expect(h.approvals.listPending()).toHaveLength(0);
  });

  test("tool timeout aborts the tool's signal and returns an error result", async () => {
    const provider = new MockProvider({ script: [{ toolUses: [{ id: "tu_slow", name: "slow", input: {} }] }, { text: "ok" }] });
    const h = harness(provider, { toolTimeoutMs: 20 });
    const res = await runTurn(h.opts);
    expect(res.status).toBe("succeeded");
    const blocks = toolResultBlocks(res.messagesToPersist[2]!);
    expect(blocks[0]!.is_error).toBe(true);
    expect(blocks[0]!.content[0]!.text).toContain("timed out");
  });

  test("oversized tool output is clipped before it reaches the model", async () => {
    const big: Tool = {
      name: "big",
      description: "Returns a lot.",
      inputSchema: z.object({}),
      risk: "read",
      run: async () => ({ content: [{ type: "text", text: "y".repeat(5000) }] }),
    };
    const registry = new ToolRegistry().register(big);
    const provider = new MockProvider({ script: [{ toolUses: [{ id: "tu_big", name: "big", input: {} }] }, { text: "ok" }] });
    const h = harness(provider, { tools: registry, maxToolResultChars: 1000 });
    const res = await runTurn(h.opts);
    const blocks = toolResultBlocks(res.messagesToPersist[2]!);
    expect(blocks[0]!.content[0]!.text!.length).toBeLessThan(1100);
    expect(blocks[0]!.content[0]!.text).toContain("[truncated: 4000 more characters omitted]");
  });

  test("untrusted connector tools are raised to ask", async () => {
    const provider = new MockProvider({ script: [{ toolUses: [{ id: "tu_w", name: "weather", input: { city: "X" } }] }, { text: "ok" }] });
    const h = harness(provider, { policy: { isConnectorTrusted: (id) => id !== "weather", approvalTimeoutMs: 10 } });
    const res = await runTurn(h.opts);
    expect(res.status).toBe("succeeded");
    expect(h.calls).toHaveLength(0);
    expect(h.events.filter((e) => e.type === "approval_required")).toHaveLength(1);
  });

  test("prior history is sent to the provider and not re-persisted", async () => {
    const provider = new MockProvider({ script: [{ text: "Yes." }] });
    const prior = [provider.userMessage("earlier"), { role: "assistant" as const, content: [{ type: "text", text: "Noted." }], text: "Noted.", createdAt: 1 }];
    const h = harness(provider, { conversation: { id: "main", messages: prior } });
    const res = await runTurn(h.opts);
    expect(provider.requests[0]!.messages).toHaveLength(3);
    expect(res.messagesToPersist).toHaveLength(2);
  });

  test("custom systemBlocks are passed through untouched", async () => {
    const provider = new MockProvider({ script: [{ text: "ok" }] });
    const h = harness(provider, { systemBlocks: ["custom persona"] });
    await runTurn(h.opts);
    expect(provider.requests[0]!.system).toEqual(["custom persona"]);
  });
});
