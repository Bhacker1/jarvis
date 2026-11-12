// executeTool policy paths with a tiny inline registry — no daemon state, no network.
import { describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import {
  InMemoryApprovalBroker,
  ToolRegistry,
  type Actor,
  type PolicyDecision,
  type Tool,
  type ToolCallRecord,
  type ToolContext,
  type TurnEvent,
} from "@jarvis/core";
import { createExecutor, describePolicy, gatedOverride, overridesView } from "../executor";

const actor: Actor = { kind: "user", via: "test" };

function fakeContext(actor: Actor, channel: string | undefined, signal: AbortSignal | undefined): ToolContext {
  const ctx: ToolContext = {
    actor,
    channel,
    dataDir: "/tmp/jarvis-executor-test",
    getSecret: () => null,
    getSetting: <T,>(_k: string, fallback: T) => fallback,
    setSetting: () => {},
    emit: () => {},
    log: () => {},
    signal,
    callTool: async () => ({ content: [{ type: "text", text: "nested not wired" }], isError: true }),
  };
  return ctx;
}

function makeTools(calls: string[]): Tool[] {
  const echo: Tool = {
    name: "echo",
    description: "Echo text back (read).",
    inputSchema: z.object({ text: z.string() }),
    risk: "read",
    async run(_ctx, input: { text: string }) {
      calls.push(`echo:${input.text}`);
      return { content: [{ type: "text", text: input.text }], summary: `echoed ${input.text}` };
    },
  };
  const send: Tool = {
    name: "send_note",
    description: "Send a note (send risk → ask by default).",
    inputSchema: z.object({ to: z.string(), body: z.string() }),
    risk: "send",
    async run(_ctx, input: { to: string; body: string }) {
      calls.push(`send:${input.to}`);
      return { content: [{ type: "text", text: `sent to ${input.to}` }] };
    },
  };
  const shell: Tool = {
    name: "run_command",
    description: "Run a shell command.",
    inputSchema: z.object({ command: z.string() }),
    risk: "shell",
    async run(_ctx, input: { command: string }) {
      calls.push(`shell:${input.command}`);
      return { content: [{ type: "text", text: "ok" }] };
    },
  };
  const boom: Tool = {
    name: "boom",
    description: "Always throws.",
    inputSchema: z.object({}),
    risk: "read",
    async run() {
      throw new Error("kaboom");
    },
  };
  const mcp: Tool = {
    name: "mcp__ext__lookup",
    description: "Tool from an untrusted MCP server (write → ask when untrusted).",
    inputSchema: z.object({ q: z.string() }),
    risk: "write",
    connectorId: "mcp:ext",
    async run(_ctx, input: { q: string }) {
      calls.push(`mcp:${input.q}`);
      return { content: [{ type: "json", value: { q: input.q } }] };
    },
  };
  return [echo, send, shell, boom, mcp];
}

function setup(opts: { overrides?: Record<string, PolicyDecision>; shellAllow?: string[]; trusted?: boolean; timeoutMs?: number } = {}) {
  const calls: string[] = [];
  const records: ToolCallRecord[] = [];
  const events: TurnEvent[] = [];
  const registry = new ToolRegistry();
  for (const t of makeTools(calls)) registry.register(t, t.connectorId ? { connectorId: t.connectorId } : {});
  const approvals = new InMemoryApprovalBroker({ defaultTimeoutMs: opts.timeoutMs ?? 5_000 });
  const deps = {
    registry: () => registry,
    approvals,
    getOverride: (name: string) => opts.overrides?.[name],
    getShellAllowlist: () => opts.shellAllow ?? [],
    isConnectorTrusted: (connectorId: string | undefined) => (connectorId ? opts.trusted ?? false : true),
    approvalTimeoutMs: () => opts.timeoutMs ?? 5_000,
    makeContext: fakeContext,
    audit: (r: ToolCallRecord) => {
      records.push(r);
    },
    onEvent: (e: TurnEvent) => {
      events.push(e);
    },
  };
  const execute = createExecutor(deps);
  return { execute, registry, approvals, calls, records, events, deps };
}

describe("executeTool policy paths", () => {
  test("auto: read tool runs immediately and is audited with decision 'auto'", async () => {
    const { execute, calls, records, events } = setup();
    const r = await execute("echo", { text: "hi" }, actor, "web");
    expect(r.isError).toBeFalsy();
    expect(r.content).toEqual([{ type: "text", text: "hi" }]);
    expect(r.summary).toBe("echoed hi");
    expect(r.approvalId).toBeUndefined();
    expect(r.decision).toBe("auto");
    expect(calls).toEqual(["echo:hi"]);
    expect(records).toHaveLength(1);
    expect(records[0]!.decision).toBe("auto");
    expect(records[0]!.actor).toEqual(actor);
    expect(events.map((e) => e.type)).toEqual(["tool_result"]);
  });

  test("deny override: tool never runs, error result, audited as 'deny'", async () => {
    const { execute, calls, records } = setup({ overrides: { echo: "deny" } });
    const r = await execute("echo", { text: "hi" }, actor);
    expect(r.isError).toBe(true);
    expect(r.content[0]).toMatchObject({ type: "text" });
    expect((r.content[0] as { text: string }).text).toContain("disabled by policy");
    expect(calls).toEqual([]);
    expect(records[0]!.decision).toBe("deny");
  });

  test("ask + approve: blocks on the approval, then runs; audited as 'approved' with approvalId", async () => {
    const { execute, approvals, calls, records, events } = setup();
    const pending = execute("send_note", { to: "bob", body: "hello" }, actor, "telegram");
    // Wait until the approval exists, then approve it by code.
    let approval = approvals.listPending()[0];
    for (let i = 0; i < 50 && !approval; i++) {
      await new Promise((r) => setTimeout(r, 5));
      approval = approvals.listPending()[0];
    }
    expect(approval).toBeDefined();
    expect(approval!.toolName).toBe("send_note");
    expect(approval!.effect).toContain("send_note");
    expect(calls).toEqual([]); // not run yet
    await approvals.resolve(approval!.code, "approved", "test");
    const r = await pending;
    expect(r.isError).toBeFalsy();
    expect(calls).toEqual(["send:bob"]);
    expect(r.approvalId).toBe(approval!.id);
    expect(r.decision).toBe("approved");
    expect(records[0]!.decision).toBe("approved");
    expect(records[0]!.approvalId).toBe(approval!.id);
    expect(events.map((e) => e.type)).toEqual(["approval_required", "approval_resolved", "tool_result"]);
  });

  test("ask + deny: error result 'declined', tool never runs, audited as 'denied'", async () => {
    const { execute, approvals, calls, records } = setup();
    const pending = execute("send_note", { to: "bob", body: "hello" }, actor);
    let approval = approvals.listPending()[0];
    for (let i = 0; i < 50 && !approval; i++) {
      await new Promise((r) => setTimeout(r, 5));
      approval = approvals.listPending()[0];
    }
    await approvals.resolve(approval!.id, "denied", "test");
    const r = await pending;
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toMatch(/Declined by the user/);
    expect(calls).toEqual([]);
    expect(records[0]!.decision).toBe("denied");
    expect(r.approvalId).toBe(approval!.id);
  });

  test("ask + timeout: expired approval → error result, tool never runs", async () => {
    const { execute, calls } = setup({ timeoutMs: 20 });
    const r = await execute("send_note", { to: "bob", body: "x" }, actor);
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toMatch(/timed out/i);
    expect(calls).toEqual([]);
  });

  test("auto override on a send tool skips the approval", async () => {
    const { execute, approvals, calls } = setup({ overrides: { send_note: "auto" } });
    const r = await execute("send_note", { to: "bob", body: "x" }, actor);
    expect(r.isError).toBeFalsy();
    expect(calls).toEqual(["send:bob"]);
    expect(approvals.listPending()).toHaveLength(0);
  });

  test("shell: allowlisted command auto-runs, anything else asks", async () => {
    const { execute, approvals, calls } = setup({ shellAllow: ["^(ls|pwd)\\b"] });
    const ok = await execute("run_command", { command: "ls -la" }, actor);
    expect(ok.isError).toBeFalsy();
    expect(calls).toEqual(["shell:ls -la"]);

    const pending = execute("run_command", { command: "rm -rf /tmp/x" }, actor);
    let approval = approvals.listPending()[0];
    for (let i = 0; i < 50 && !approval; i++) {
      await new Promise((r) => setTimeout(r, 5));
      approval = approvals.listPending()[0];
    }
    expect(approval!.effect).toContain("rm -rf /tmp/x");
    await approvals.resolve(approval!.id, "denied", "test");
    const r = await pending;
    expect(r.isError).toBe(true);
    expect(calls).toEqual(["shell:ls -la"]);
  });

  test("untrusted connector raises write → ask; trusted runs", async () => {
    const untrusted = setup({ trusted: false });
    const p = untrusted.execute("mcp__ext__lookup", { q: "x" }, actor);
    let approval = untrusted.approvals.listPending()[0];
    for (let i = 0; i < 50 && !approval; i++) {
      await new Promise((r) => setTimeout(r, 5));
      approval = untrusted.approvals.listPending()[0];
    }
    expect(approval).toBeDefined();
    await untrusted.approvals.resolve(approval!.id, "approved", "test");
    expect((await p).isError).toBeFalsy();

    const trusted = setup({ trusted: true });
    const r = await trusted.execute("mcp__ext__lookup", { q: "y" }, actor);
    expect(r.isError).toBeFalsy();
    expect(trusted.approvals.listPending()).toHaveLength(0);
    expect(trusted.calls).toEqual(["mcp:y"]);
  });

  test("unknown tool and invalid input are errors (decision 'deny'), never executed", async () => {
    const { execute, calls } = setup();
    const unknown = await execute("nope", {}, actor);
    expect(unknown.isError).toBe(true);
    expect((unknown.content[0] as { text: string }).text).toContain('Unknown tool "nope"');
    const bad = await execute("echo", { text: 42 }, actor);
    expect(bad.isError).toBe(true);
    expect((bad.content[0] as { text: string }).text).toContain("Invalid input");
    expect(calls).toEqual([]);
  });

  test("a throwing tool becomes an error result, not an exception", async () => {
    const { execute } = setup();
    const r = await execute("boom", {}, actor);
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toContain("kaboom");
  });

  test("no registry yet → not-ready error result", async () => {
    const { deps } = setup();
    const execute = createExecutor({ ...deps, registry: () => null });
    const r = await execute("echo", { text: "x" }, actor);
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toContain("registry has not started");
  });
});

describe("policy helpers", () => {
  test("overridesView reads settings lazily and ignores junk", () => {
    const store: Record<string, unknown> = { a: "deny", b: "bogus" };
    const view = overridesView((k) => store[k] as PolicyDecision | undefined);
    expect(view.a).toBe("deny");
    expect(view.b).toBeUndefined();
    expect(view.c).toBeUndefined();
    store.c = "ask";
    expect(view.c).toBe("ask");
  });

  test("describePolicy reports configured vs effective policy", () => {
    const { registry, deps } = setup({ overrides: { echo: "ask" }, trusted: false });
    const echo = describePolicy(registry.get("echo")!, deps);
    expect(echo).toEqual({ override: "ask", policy: "ask", effectivePolicy: "ask" });
    const send = describePolicy(registry.get("send_note")!, deps);
    expect(send).toEqual({ override: null, policy: "ask", effectivePolicy: "ask" });
    const mcp = describePolicy(registry.get("mcp__ext__lookup")!, deps);
    expect(mcp).toEqual({ override: null, policy: "auto", effectivePolicy: "ask" });
    const shell = describePolicy(registry.get("run_command")!, deps);
    expect(shell.policy).toBe("ask");
  });
});

describe("self-gated tools (text_contact)", () => {
  test("an ask override does not prompt in the executor: the tool files the one approval itself", async () => {
    expect(gatedOverride("text_contact", "ask")).toBe("auto");
    expect(gatedOverride("text_contact", "deny")).toBe("deny");
    expect(gatedOverride("text_contact", undefined)).toBeUndefined();
    expect(gatedOverride("send_note", "ask")).toBe("ask");
    const calls: string[] = [];
    const registry = new ToolRegistry();
    registry.register({
      name: "text_contact",
      description: "self-gated",
      inputSchema: z.object({ who: z.string() }),
      risk: "write",
      async run(_ctx, input: { who: string }) {
        calls.push(input.who);
        return { content: [{ type: "text", text: "awaiting approval" }] };
      },
    } as Tool);
    const approvals = new InMemoryApprovalBroker({ defaultTimeoutMs: 1_000 });
    const execute = createExecutor({
      registry: () => registry,
      approvals,
      getOverride: (name) => gatedOverride(name, name === "text_contact" ? "ask" : undefined),
      getShellAllowlist: () => [],
      isConnectorTrusted: () => true,
      approvalTimeoutMs: () => 1_000,
      makeContext: fakeContext,
    });
    const r = await execute("text_contact", { who: "Pepper" }, actor);
    expect(r.isError).toBeFalsy();
    expect(calls).toEqual(["Pepper"]);
    expect(approvals.listPending()).toEqual([]);
  });
});
