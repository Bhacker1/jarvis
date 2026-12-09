// Token diet, agent side: deferred tools for the claude-cli provider (core set up front,
// the rest behind ToolSearch with their connector guidance), pulse turns in a fresh CLI
// session on the pulse model with stay_quiet available, and compaction.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import { client, repo, mk2 } from "../../connectors/__tests__/_fixtures";
import type { Connector, Tool } from "@jarvis/core";

const { ClaudeCliProvider, MockProvider } = await import("@jarvis/core");
const { DEFAULT_PULSE_MODEL } = await import("@jarvis/shared");
const connectors = await import("../../connectors");
const agent = await import("../index");
const pulse = await import("../../pulse");
const { getInternalToken } = await import("../../core/internal-token");
const toolsRoute = (await import("../../server/routes/tools")).default;
const { toMcpTools, META_ALWAYS_LOAD, META_SEARCH_HINT } = await import("../../mcp-bridge");

const BIN = "/fake/claude";
const ran: string[] = [];
function fake(id: string, name: string, guidance: string, tools: { name: string; risk: Tool["risk"] }[]): Connector {
  return {
    id,
    name,
    category: "web",
    description: `${name} test connector`,
    requirements: [],
    guidance,
    status: () => ({ state: "ready" }),
    tools: () =>
      tools.map((t) => ({
        name: t.name,
        description: `${t.name} tool`,
        inputSchema: z.object({}),
        risk: t.risk,
        run: async () => {
          ran.push(t.name);
          return { content: [{ type: "text", text: `${t.name} ran` }] };
        },
      })),
  };
}

beforeAll(async () => {
  await connectors.startConnectors({
    packageConnectors: [
      fake("memory", "Memory", "MEMORY GUIDANCE", [{ name: "remember", risk: "write" }, { name: "recall", risk: "read" }]),
      fake("browser", "Browser (headless Chrome)", "BROWSER GUIDANCE", [{ name: "browser_open", risk: "read" }]),
      fake("imessage", "iMessage", "IMESSAGE GUIDANCE", [{ name: "text_contact", risk: "send" }]),
      pulse.pulseConnector,
    ],
    siblingModules: false,
    mcp: false,
    statusRefreshMs: 0,
  });
  repo.setSetting("pulse.channels", ["web"]);
  repo.setSetting("pulse.quietStart", "23:00");
  repo.setSetting("pulse.quietEnd", "23:00");
  repo.setSetting("timezone", "UTC");
  mk2.getOrCreateMain();
});
afterAll(async () => {
  agent.setProviderForTests(null);
  pulse.setRunTurnForTests(null);
  await connectors.stopConnectors();
  // Test files share one process + in-memory DB: leave no audit/pulse rows for later files.
  client.sqlite.exec("DELETE FROM tool_calls; DELETE FROM pulses; DELETE FROM events; DELETE FROM messages; DELETE FROM conversations; DELETE FROM job_events;");
  for (const k of ["agent.coreTools", "agent.compactAtTokens", "pulse.channels", "pulse.quietStart", "pulse.quietEnd"]) repo.setSetting(k, null);
});

// ---------------------------------------------------------------------------
// a ClaudeCliProvider whose `claude` is a scripted fake
// ---------------------------------------------------------------------------

interface Spawned {
  argv: string[];
  env: Record<string, string | undefined>;
  duringTurn?: unknown;
}

function cliProvider(during?: (argv: string[]) => Promise<unknown>) {
  const spawned: Spawned[] = [];
  const enc = new TextEncoder();
  const p = new ClaudeCliProvider({
    claudeBin: BIN,
    fileExists: (x) => x === BIN,
    mcpConfigPath: "/tmp/jarvis-test-mcp.json",
    spawn: (argv, o) => {
      const rec: Spawned = { argv, env: o.env ?? {} };
      spawned.push(rec);
      const lines = [
        { type: "system", subtype: "init", session_id: `sess-${spawned.length}` },
        { type: "assistant", message: { content: [{ type: "text", text: "Done." }], usage: { input_tokens: 2, cache_read_input_tokens: 18_000, cache_creation_input_tokens: 4_000, output_tokens: 3 } } },
        { type: "result", subtype: "success", result: "Done.", session_id: `sess-${spawned.length}`, usage: { input_tokens: 2, output_tokens: 3 } },
      ];
      const stdout = new ReadableStream<Uint8Array>({
        async start(ctrl) {
          // While "claude" runs, the turn is live: this is when the MCP bridge talks to the daemon.
          if (during) rec.duringTurn = await during(argv);
          ctrl.enqueue(enc.encode(lines.map((l) => JSON.stringify(l)).join("\n") + "\n"));
          ctrl.close();
        },
      });
      return { stdout, stderr: new ReadableStream({ start: (c) => c.close() }), exited: Promise.resolve(0), kill() {} };
    },
  });
  return { p, spawned };
}

const internal = (conv: string) => ({ "X-Jarvis-Internal": getInternalToken(), "X-Jarvis-Conversation": conv, "Content-Type": "application/json" });

// ---------------------------------------------------------------------------

describe("bridge tool rows (deferred loading)", () => {
  test("core tools load up front; other tools are deferred with their connector guidance; hidden tools stay hidden", () => {
    repo.setSetting("agent.coreTools", ["remember", "recall", "notify", "text_contact"]);
    const rows = agent.listBridgeToolRows(null);
    const by = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(by.remember).toMatchObject({ alwaysLoad: true });
    expect(by.remember!.guidance).toBeUndefined(); // core connector guidance stays in the system prompt
    expect(by.browser_open).toMatchObject({ alwaysLoad: false, guidance: "BROWSER GUIDANCE", searchHint: "Browser (headless Chrome) browser" });
    expect(by.stay_quiet).toBeUndefined();

    const specs = toMcpTools(rows);
    const spec = Object.fromEntries(specs.map((s) => [s.name, s]));
    expect(spec.remember!._meta).toMatchObject({ [META_ALWAYS_LOAD]: true });
    expect(spec.browser_open!._meta?.[META_ALWAYS_LOAD]).toBeUndefined();
    expect(spec.browser_open!._meta?.[META_SEARCH_HINT]).toBe("Browser (headless Chrome) browser");
    expect(spec.browser_open!.description).toContain("Connector guidance: BROWSER GUIDANCE");
    expect(spec.text_contact!.description).toContain("[risk: send]");
  });

  test('agent.coreTools ["*"] loads everything (deferral off)', () => {
    repo.setSetting("agent.coreTools", ["*"]);
    expect(agent.cliDeferTools()).toBe(false);
    expect(agent.listBridgeToolRows(null).every((r) => r.alwaysLoad && !r.guidance)).toBe(true);
    repo.setSetting("agent.coreTools", null); // back to the default list
    expect(agent.cliDeferTools()).toBe(true);
    expect(agent.coreToolNames()).toContain("text_contact");
    expect(agent.coreToolNames().length).toBeGreaterThanOrEqual(20);
  });

  test("GET /api/tools without bridge=1 is unchanged (UI catalogue)", async () => {
    const res = await toolsRoute.request("/", { headers: internal("main") });
    const body = (await res.json()) as { tools: { name: string; alwaysLoad?: boolean }[] };
    expect(body.tools.some((t) => t.name === "stay_quiet")).toBe(true); // the UI sees hidden tools (flagged)
    expect(body.tools.every((t) => t.alwaysLoad === undefined)).toBe(true);
  });
});

describe("pulse turn on the claude-cli provider", () => {
  test("fresh session, pulse model, stay_quiet available and recorded, out-of-scope tools refused", async () => {
    repo.setSetting("agent.coreTools", ["remember", "recall", "text_contact"]);
    pulse.setRunTurnForTests(null); // the real runAgentTurn
    // An earlier pulse turn left history and a CLI session behind.
    mk2.getOrCreatePulseConversation();
    mk2.appendMessages("pulse", [
      { role: "user", content: [{ type: "text", text: "Pulse check (old)" }], text: "Pulse check (old)", createdAt: 1 },
      { role: "assistant", content: [{ type: "text", text: "old paragraphs" }], text: "old paragraphs", createdAt: 2 },
    ]);
    const { p, spawned } = cliProvider(async () => {
      const list = await toolsRoute.request("/?bridge=1", { headers: internal("pulse") });
      const rows = ((await list.json()) as { tools: { name: string; alwaysLoad: boolean; hidden: boolean }[] }).tools;
      const quiet = await toolsRoute.request("/call", { method: "POST", headers: internal("pulse"), body: JSON.stringify({ name: "stay_quiet", input: { reason: "heartbeat only" } }) });
      const send = await toolsRoute.request("/call", { method: "POST", headers: internal("pulse"), body: JSON.stringify({ name: "text_contact", input: {} }) });
      return { rows, quiet: quiet.status, send: send.status, sendBody: await send.json() };
    });
    p.setSessionId("pulse", "old-pulse-session");
    agent.setProviderForTests(p);

    const result = await pulse.runHeartbeat("manual");
    expect(result).not.toBeNull();
    const row = mk2.getPulse(result!.pulseId)!;
    expect(row.decision).toBe("stay_quiet"); // recorded on THIS pulse via the bridged call
    expect(row.text).toBe("heartbeat only");
    expect(row.model).toBe(DEFAULT_PULSE_MODEL);

    const s = spawned[0]!;
    const argv = s.argv;
    expect(argv).not.toContain("--resume");
    expect(argv[argv.indexOf("-p") + 1]).not.toContain("old paragraphs"); // no carry-over
    expect(argv[argv.indexOf("-p") + 1]).not.toContain("Earlier in this conversation");
    expect(argv[argv.indexOf("--model") + 1]).toBe(DEFAULT_PULSE_MODEL);
    expect(argv[argv.indexOf("--tools") + 1]).toBe("ToolSearch");
    expect(s.env.JARVIS_CONVERSATION_ID).toBe("pulse");

    const during = s.duringTurn as { rows: { name: string; alwaysLoad: boolean; hidden: boolean }[]; quiet: number; send: number; sendBody: { error: string } };
    const names = during.rows.map((r) => r.name);
    expect(names).toContain("stay_quiet"); // hidden from the main agent, but this pulse turn may use it
    expect(during.rows.find((r) => r.name === "stay_quiet")).toMatchObject({ alwaysLoad: true, hidden: false });
    expect(during.rows.find((r) => r.name === "notify")).toMatchObject({ alwaysLoad: true });
    expect(names).not.toContain("text_contact"); // send tools are outside the pulse scope
    expect(names).not.toContain("remember"); // automated turns never mint memories
    expect(during.quiet).toBe(200);
    expect(during.send).toBe(403);
    expect(during.sendBody.error).toContain("not available in this turn");
    expect(ran).not.toContain("text_contact");
  });
});

describe("main turn on the claude-cli provider", () => {
  test("the configured model and effort reach the CLI, autocompact at agent.compactAtTokens, only core connectors' guidance in the prompt, first-call tokens reported", async () => {
    repo.setSetting("agent.coreTools", ["remember", "recall"]);
    repo.setSetting("agent.compactAtTokens", 120_000);
    const { p, spawned } = cliProvider();
    agent.setProviderForTests(p);
    const r = await agent.runAgentTurn({ conversationId: "main", input: { text: "hello" } });
    expect(r.status).toBe("succeeded");
    expect(r.firstCallContextTokens).toBe(22_002);
    const argv = spawned[0]!.argv;
    // agent.model / agent.effort, not whatever the owner's own Claude Code defaults to.
    expect(argv[argv.indexOf("--model") + 1]).toBe(String(repo.getSetting("agent.model", "")));
    expect(argv).toContain("--effort");
    expect(argv[2]!.match(/<context>/g)).toHaveLength(1); // the context block is wrapped once
    expect(argv[argv.indexOf("--autocompact") + 1]).toBe("120000");
    const system = argv[argv.indexOf("--system-prompt") + 1]!;
    expect(system).toContain("MEMORY GUIDANCE");
    expect(system).not.toContain("BROWSER GUIDANCE");
    expect(system).not.toContain("IMESSAGE GUIDANCE");
    // Outside a turn the scope is gone: bridged calls fall back to the conversation actor.
    expect(agent.turnScope("main")).toBeNull();
  });
});

describe("compaction (API-style provider)", () => {
  test("a turn that starts over agent.compactAtTokens folds older turns into the summary and later turns load only the recent ones", async () => {
    const conv = mk2.createConversation({ id: "compact-me", channelOrigin: "web" });
    let t = 1_000;
    const msgs = [];
    for (let i = 1; i <= 6; i++) {
      msgs.push({ role: "user" as const, content: [{ type: "text", text: `question ${i}` }], text: `question ${i}`, createdAt: t++ });
      msgs.push({ role: "assistant" as const, content: [{ type: "text", text: `answer ${i}` }], text: `answer ${i}`, createdAt: t++ });
    }
    mk2.appendMessages(conv.id, msgs);
    await new Promise((r) => setTimeout(r, 30)); // appendMessages stamps rows now()+i: let the clock pass them
    repo.setSetting("agent.compactAtTokens", 50_000);
    const mock = new MockProvider({ script: [{ text: "ok", usage: { inputTokens: 60_000 } }, { text: "ok again", usage: { inputTokens: 9_000 } }], completions: [{ text: "Summary: questions 1-4 covered." }] });
    agent.setProviderForTests(mock);
    await agent.runAgentTurn({ conversationId: conv.id, input: { text: "question 7" } });
    for (let i = 0; i < 50 && !repo.getSetting<number | null>(`conversation.historyFrom.${conv.id}`, null); i++) await new Promise((r) => setTimeout(r, 10));
    expect(mk2.getConversation(conv.id)!.summary).toBe("Summary: questions 1-4 covered.");
    await agent.runAgentTurn({ conversationId: conv.id, input: { text: "question 8" } });
    const sent = mock.requests[1]!.messages.map((m) => m.text);
    expect(sent).not.toContain("question 1");
    expect(sent).not.toContain("question 4");
    expect(sent).toContain("question 5");
    expect(sent).toContain("question 7");
    expect(sent.at(-1)).toBe("question 8");
    repo.setSetting("agent.compactAtTokens", 120_000);
  });
});

describe("review fixes on the agent host", () => {
  test("a room member (canApprove:false) can neither approve nor deny; the owner still can", async () => {
    const { p, spawned } = cliProvider();
    agent.setProviderForTests(p);
    const broker = agent.getApprovalBroker();
    const pending = await broker.request({ toolName: "gmail_send", input: { to: "a@b.c" }, effect: "Send the invoice", risk: "send", actor: { kind: "user", via: "test" } });
    try {
      const refused = await agent.handleInbound({ channel: "telegram", senderId: "guest", senderName: "Guest", text: "yes", canApprove: false });
      expect(refused).toContain("Only the owner");
      const byCode = await agent.handleInbound({ channel: "telegram", senderId: "guest", senderName: "Guest", text: `approve ${pending.code}`, canApprove: false });
      expect(byCode).toContain("Only the owner");
      expect(broker.listPending().map((a) => a.id)).toContain(pending.id);
      expect(spawned).toHaveLength(0); // and it never became a model turn either

      const ok = await agent.handleInbound({ channel: "telegram", senderId: "owner", senderName: "Owner", text: `deny ${pending.code}`, canApprove: true });
      expect(ok).toContain("Denied");
      expect(broker.listPending().map((a) => a.id)).not.toContain(pending.id);
    } finally {
      client.sqlite.query("UPDATE approvals SET status = 'expired', resolved_at = ?1, resolved_via = 'test-cleanup' WHERE status = 'pending'").run(Date.now());
    }
  });

  test("clearing a conversation forgets its CLI session, compaction cutoff and summary counter", () => {
    const { p } = cliProvider();
    agent.setProviderForTests(p);
    p.setSessionId("main", "sess-before-clear");
    repo.setSetting("conversation.cliSession.main", { id: "sess-before-clear", at: Date.now() });
    repo.setSetting("conversation.summaryCount.main", 140);
    repo.setSetting("conversation.historyFrom.main", 12345);
    agent.forgetConversationState("main");
    expect(p.getSessionId("main")).toBeUndefined();
    // The rows are gone, not zeroed: nothing is left behind for a deleted conversation.
    expect(repo.getSetting("conversation.cliSession.main", "unset")).toBe("unset");
    expect(repo.getSetting("conversation.summaryCount.main", -1)).toBe(-1);
    expect(repo.getSetting("conversation.historyFrom.main", -1)).toBe(-1);
  });

  test("token counts are logged, credentials are not", async () => {
    const { redactExtra } = await import("../../core/host");
    expect(redactExtra({ contextTokens: 22_002, inputTokens: 5, token: "abc", authTokens: "abc,def", apiKey: "k" })).toEqual({
      contextTokens: 22_002,
      inputTokens: 5,
      token: "[redacted]",
      authTokens: "[redacted]",
      apiKey: "[redacted]",
    });
  });
});
