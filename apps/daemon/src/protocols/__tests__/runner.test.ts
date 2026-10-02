// Toolchain runs end to end on an in-memory DB with a fake tool executor and a
// fake agent sub-turn: templating between steps, onError stop/continue, log
// persistence, concurrency (409), cancel, dry run, event-triggered runs and
// the WS/bus/pulse-event fan-out.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";

process.env.JARVIS_DB_PATH = ":memory:";
const DATA = `${process.env.TMPDIR || "/tmp"}/jarvis-test-protocols-runner-${process.pid}`;
process.env.JARVIS_DATA_DIR = DATA;
fs.mkdirSync(DATA, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const mk2 = await import("../../db/repo-mk2");
const { bus } = await import("../../core/bus");
const { hub } = await import("../../server/ws");
const host = await import("../../core/host");
const protocols = await import("../index");
const { protocolsConnector } = await import("../connector");

type Call = { name: string; input: unknown; actor: unknown };
const calls: Call[] = [];
let failTools = new Set<string>();
let slowTools = new Set<string>();

const defaultExecutor: NonNullable<Parameters<typeof protocols.setExecutorForTests>[0]> = async (name, input, actor, _channel, opts) => {
  calls.push({ name, input, actor });
  if (slowTools.has(name)) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 5_000);
      opts?.signal?.addEventListener("abort", () => {
        clearTimeout(t);
        resolve();
      });
    });
    if (opts?.signal?.aborted) return { content: [{ type: "text", text: "aborted" }], isError: true, summary: "aborted" };
  }
  if (failTools.has(name)) return { content: [{ type: "text", text: `${name} exploded` }], isError: true, summary: `${name} exploded` };
  if (name === "echo") return { content: [{ type: "text", text: String((input as { text?: unknown }).text ?? "") }], summary: "echoed" };
  if (name === "json") return { content: [{ type: "json", value: { n: 7, nested: { ok: true } } }] };
  return { content: [{ type: "text", text: `${name}:${JSON.stringify(input)}` }] };
};
protocols.setExecutorForTests(defaultExecutor);

const agentCalls: { conversationId: string; text: string; maxIterations: number }[] = [];
protocols.setAgentTurnForTests(async (o) => {
  agentCalls.push({ conversationId: o.conversationId, text: o.input.text, maxIterations: o.maxIterations });
  const goal = o.input.text.split("\n").find((l) => l.startsWith("Goal:")) ?? "";
  return { status: "succeeded", text: `agent did: ${goal}` };
});

// Capture WS globals + bus + host events.
const globals: { kind: string; data: unknown }[] = [];
const origGlobal = hub.global.bind(hub);
hub.global = (kind: string, data: unknown) => {
  globals.push({ kind, data });
  origGlobal(kind, data);
};
const busRuns: { protocolId: string; runId: string; status: string }[] = [];
bus.on("protocol_run", (p) => void busRuns.push({ protocolId: p.protocolId, runId: p.runId, status: p.status }));
const hostEvents: { type: string; data?: Record<string, unknown> }[] = [];
host.setEventListener((e) => hostEvents.push({ type: e.type, data: e.data }));

function connectorTool(name: string) {
  const t = protocolsConnector.tools(host.makeConnectorContext("protocols")).find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}
const ctxFor = (actor: Parameters<typeof host.makeToolContext>[0]) => host.makeToolContext(actor, "web");

function makeToolchain(over: Partial<Parameters<typeof mk2.createProtocol>[0]> = {}) {
  return mk2.createProtocol({
    name: over.name ?? "Chain",
    goal: "test",
    definition: over.definition ?? {
      kind: "toolchain",
      steps: [
        { id: "first", tool: "json", input: {}, onError: "stop" },
        { id: "second", tool: "echo", input: { text: "n={{steps.first.json.n}} ok={{steps.first.json.nested.ok}} ev={{event.data.who}} at={{now}}" }, onError: "stop" },
        { id: "third", tool: "echo", input: { text: "prev: {{steps.second.output}}" }, onError: "stop" },
      ],
    },
    trigger: over.trigger ?? { type: "manual" },
    policy: over.policy ?? "ask",
    status: over.status ?? "active",
    createdBy: "user",
  });
}

beforeAll(async () => {
  await protocols.startProtocols();
});
afterAll(async () => {
  await protocols.stopProtocols();
  host.setEventListener(null);
  fs.rmSync(DATA, { recursive: true, force: true });
});
beforeEach(() => {
  calls.length = 0;
  globals.length = 0;
  busRuns.length = 0;
  hostEvents.length = 0;
  agentCalls.length = 0;
  failTools = new Set();
  slowTools = new Set();
});

describe("toolchain runs", () => {
  test("templates flow between steps; run + log persisted; WS/bus/pulse fan-out", async () => {
    const p = makeToolchain();
    const run = await protocols.runProtocol(p.id, { trigger: "manual", event: { type: "x", data: { who: "bob" } } });
    expect(run.status).toBe("succeeded");
    expect(run.trigger).toBe("manual");
    expect(run.startedAt).not.toBeNull();
    expect(run.finishedAt).not.toBeNull();
    expect(run.outputText).toMatch(/^prev: n=7 ok=true ev=bob at=\d{4}-\d{2}-\d{2}T/);
    expect(calls.map((c) => c.name)).toEqual(["json", "echo", "echo"]);
    expect((calls[1]!.input as { text: string }).text).toMatch(/^n=7 ok=true ev=bob at=/);
    expect(calls[0]!.actor).toEqual({ kind: "protocol", protocolId: p.id, runId: run.id });

    const stored = mk2.getProtocolRun(run.id)!;
    expect(stored.log.length).toBeGreaterThanOrEqual(7);
    expect(stored.log.filter((l) => l.step === "second").map((l) => l.level)).toEqual(["info", "info"]);
    expect(stored.log.at(-1)!.message).toBe("run succeeded");

    const after = mk2.getProtocol(p.id)!;
    expect(after.runCount).toBe(1);
    expect(after.lastRunAt).not.toBeNull();

    const kinds = globals.filter((g) => g.kind === "protocol_run").map((g) => (g.data as { status: string }).status);
    expect(kinds).toEqual(["queued", "running", "succeeded"]);
    expect(busRuns.map((b) => b.status)).toEqual(["queued", "running", "succeeded"]);
    const ev = hostEvents.find((e) => e.type === "protocol.finished");
    expect(ev?.data?.protocolId).toBe(p.id);
    expect(ev?.data?.runId).toBe(run.id);
  });

  test("onError stop fails the run at the failing step; later steps do not run", async () => {
    const p = makeToolchain({
      definition: {
        kind: "toolchain",
        steps: [
          { id: "a", tool: "echo", input: { text: "one" }, onError: "stop" },
          { id: "b", tool: "bad", input: {}, onError: "stop" },
          { id: "c", tool: "echo", input: { text: "never" }, onError: "stop" },
        ],
      },
    });
    failTools = new Set(["bad"]);
    const run = await protocols.runProtocol(p.id);
    expect(run.status).toBe("failed");
    expect(run.error).toBe('step "b" failed: bad exploded');
    expect(run.outputText).toBe("one");
    expect(calls.map((c) => c.name)).toEqual(["echo", "bad"]);
    const errLog = mk2.getProtocolRun(run.id)!.log.find((l) => l.step === "b" && l.level === "error");
    expect(errLog?.message).toContain("bad exploded");
    expect(hostEvents.some((e) => e.type === "protocol.failed")).toBe(true);
  });

  test("onError continue skips the failing step and the run succeeds with a note", async () => {
    const p = makeToolchain({
      definition: {
        kind: "toolchain",
        steps: [
          { id: "a", tool: "bad", input: {}, onError: "continue" },
          { id: "b", tool: "echo", input: { text: "after [{{steps.a.output}}]" }, onError: "stop" },
        ],
      },
    });
    failTools = new Set(["bad"]);
    const run = await protocols.runProtocol(p.id);
    expect(run.status).toBe("succeeded");
    expect(run.error).toBe("1 step(s) failed and were skipped");
    expect(run.outputText).toBe("after [bad exploded]");
    const levels = mk2.getProtocolRun(run.id)!.log.filter((l) => l.step === "a").map((l) => l.level);
    expect(levels).toEqual(["info", "warn"]);
  });

  test("agent steps run a bounded sub-turn in the protocol's conversation and pin its id in meta", async () => {
    const p = makeToolchain({
      definition: {
        kind: "toolchain",
        steps: [
          { id: "a", tool: "echo", input: { text: "facts" }, onError: "stop" },
          { id: "b", agent: { goal: "Summarise the facts", maxIterations: 3 }, onError: "stop" },
          { id: "c", tool: "echo", input: { text: "final: {{steps.b.output}}" }, onError: "stop" },
        ],
      },
    });
    const run = await protocols.runProtocol(p.id);
    expect(run.status).toBe("succeeded");
    expect(agentCalls).toHaveLength(1);
    expect(agentCalls[0]!.conversationId).toBe(`protocol:${p.id}`);
    expect(agentCalls[0]!.maxIterations).toBe(3);
    expect(agentCalls[0]!.text).toContain("Goal: Summarise the facts");
    expect(agentCalls[0]!.text).toContain("[a]: facts");
    expect(run.outputText).toBe("final: agent did: Goal: Summarise the facts");
    expect(mk2.getConversation(`protocol:${p.id}`)).not.toBeNull();
    expect((mk2.getProtocol(p.id)!.definition.meta as { conversationId: string }).conversationId).toBe(`protocol:${p.id}`);
  });

  test("one run per protocol: a second start is a 409 ProtocolBusyError; cancel aborts", async () => {
    const p = makeToolchain({
      definition: { kind: "toolchain", steps: [{ id: "slow", tool: "slow", input: {}, onError: "stop" }, { id: "x", tool: "echo", input: { text: "never" }, onError: "stop" }] },
    });
    slowTools = new Set(["slow"]);
    const { run, done } = protocols.startRun(p.id);
    expect(protocols.isRunning(p.id)).toBe(true);
    expect(() => protocols.startRun(p.id)).toThrow(protocols.ProtocolBusyError);
    try {
      protocols.startRun(p.id);
    } catch (e) {
      expect((e as InstanceType<typeof protocols.ProtocolBusyError>).status).toBe(409);
      expect((e as InstanceType<typeof protocols.ProtocolBusyError>).runId).toBe(run.id);
    }
    expect(protocols.cancelRun(run.id)).toBe(true);
    const finished = await done;
    expect(finished.status).toBe("cancelled");
    expect(protocols.isRunning(p.id)).toBe(false);
    expect(calls.map((c) => c.name)).toEqual(["slow"]);
    expect(hostEvents.some((e) => e.type.startsWith("protocol."))).toBe(false); // cancelled → no pulse event
    expect(protocols.cancelRun(run.id)).toBe(false);
  });

  test("archived protocols refuse to run; unknown ids 404", () => {
    const p = makeToolchain({ status: "archived" });
    expect(() => protocols.startRun(p.id)).toThrow(protocols.ProtocolStateError);
    expect(() => protocols.startRun("nope")).toThrow(protocols.ProtocolNotFoundError);
  });
});

describe("deletion and late cancels", () => {
  test("deleting the protocol while a run is still finishing does not reject the run", async () => {
    // a tool that ignores the abort signal for a while
    protocols.setExecutorForTests(async (name) => {
      await Bun.sleep(150);
      return { content: [{ type: "text", text: `${name} done` }] };
    });
    try {
      const p = makeToolchain({ definition: { kind: "toolchain", steps: [{ id: "a", tool: "stubborn", input: {}, onError: "stop" }] } });
      const { run, done } = protocols.startRun(p);
      await Bun.sleep(20);
      protocols.cancelRun(run.id);
      expect(mk2.deleteProtocol(p.id)).toBe(true);
      const finished = await done; // must resolve, not reject with "null is not an object"
      expect(finished.id).toBe(run.id);
      expect(finished.status).toBe("succeeded"); // the stubborn step completed; the late cancel does not rewrite it
      expect(mk2.getProtocolRun(run.id)).toBeNull();
      expect(protocols.isRunning(p.id)).toBe(false);
    } finally {
      protocols.setExecutorForTests(defaultExecutor);
    }
  });

  test("a cancel that lands after the last step succeeded keeps the run succeeded", async () => {
    protocols.setExecutorForTests(async (name, _input, _actor, _channel, opts) => {
      await Bun.sleep(30); // ignores the signal: the step's work completes regardless
      return { content: [{ type: "text", text: `${name} done` }], summary: opts?.signal?.aborted ? "aborted-but-done" : "done" };
    });
    try {
      const p = makeToolchain({ definition: { kind: "toolchain", steps: [{ id: "a", tool: "final", input: {}, onError: "stop" }] } });
      const { run, done } = protocols.startRun(p);
      await Bun.sleep(10);
      protocols.cancelRun(run.id); // arrives mid-step; the step still completes with its result
      const finished = await done;
      expect(finished.status).toBe("succeeded");
      expect(finished.outputText).toBe("final done");
      expect(finished.log.some((l) => l.message.includes("cancel requested after"))).toBe(true);
      expect(hostEvents.some((e) => e.type === "protocol.finished" && e.data?.runId === run.id)).toBe(true);
    } finally {
      protocols.setExecutorForTests(defaultExecutor);
    }
  });
});

describe("dry run", () => {
  test("resolves inputs against a sample event without executing", () => {
    const p = makeToolchain();
    const plan = protocols.dryRun(p.id, { type: "x", data: { who: "alice" } }, new Date("2026-01-01T00:00:00Z"));
    expect(calls).toHaveLength(0);
    expect(plan.protocolId).toBe(p.id);
    expect(plan.steps.map((s) => s.id)).toEqual(["first", "second", "third"]);
    expect((plan.steps[1]!.resolvedInput as { text: string }).text).toBe("n= ok= ev=alice at=2026-01-01T00:00:00.000Z");
    expect((plan.steps[2]!.resolvedInput as { text: string }).text).toBe("prev: {{steps.second.output}}");
    expect(plan.steps[0]!.tool).toBe("json");
  });

  test("script protocols return the source", () => {
    const p = mk2.createProtocol({ name: "S", definition: { kind: "script", source: "console.log(1)" }, status: "draft" });
    const plan = protocols.dryRun(p.id);
    expect(plan.steps).toEqual([]);
    expect(plan.script).toBe("console.log(1)");
    expect(plan.timeoutMs).toBe(protocols.DEFAULT_SCRIPT_TIMEOUT_MS);
  });
});

describe("scheduler integration", () => {
  test("event_emitted on the bus fires matching active protocols with the event in scope", async () => {
    const p = makeToolchain({
      trigger: { type: "event", eventType: "gmail.*", filter: { important: true } },
      definition: { kind: "toolchain", steps: [{ id: "a", tool: "echo", input: { text: "from {{event.data.from}}" }, onError: "stop" }] },
    });
    const paused = makeToolchain({ status: "paused", trigger: { type: "event", eventType: "gmail.*" } });
    // In production the pulse engine's host listener re-emits every persisted event on the bus.
    const ev = host.emitEvent({ type: "gmail.new", title: "Mail", source: "test", data: { from: "bob", important: true }, fingerprint: `t-${Date.now()}` });
    expect(ev).not.toBeNull();
    bus.emit("event_emitted", { event: ev! });
    // wait for the fired run to settle
    for (let i = 0; i < 50 && protocols.isRunning(p.id); i++) await Bun.sleep(20);
    const runs = mk2.listProtocolRuns({ protocolId: p.id });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.trigger).toBe("event:gmail.new");
    expect(runs[0]!.status).toBe("succeeded");
    expect(runs[0]!.outputText).toBe("from bob");
    expect(mk2.listProtocolRuns({ protocolId: paused.id })).toHaveLength(0);
  });

  test("tick() fires due cron/interval protocols only once per minute", async () => {
    mk2.listProtocols({ limit: 1000 }).forEach((p) => mk2.setProtocolStatus(p.id, "archived"));
    const cron = makeToolchain({ trigger: { type: "cron", expr: "30 7 * * *" }, definition: { kind: "toolchain", steps: [{ id: "a", tool: "echo", input: { text: "cron" }, onError: "stop" }] } });
    const interval = makeToolchain({ trigger: { type: "interval", everyMs: 60_000 }, definition: { kind: "toolchain", steps: [{ id: "a", tool: "echo", input: { text: "int" }, onError: "stop" }] } });
    const now = new Date(2026, 4, 5, 7, 30, 5);
    const due = protocols.tick(now);
    expect(due.map((d) => d.protocol.id).sort()).toEqual([cron.id, interval.id].sort());
    for (let i = 0; i < 50 && (protocols.isRunning(cron.id) || protocols.isRunning(interval.id)); i++) await Bun.sleep(20);
    // same minute again: nothing (cron deduped by minute; interval ran < 60s ago relative to real clock → lastRunAt is "now" so compare with a far-future tick)
    expect(protocols.tick(new Date(2026, 4, 5, 7, 30, 40))).toEqual([]);
    expect(mk2.listProtocolRuns({ protocolId: cron.id })).toHaveLength(1);
    // next day at 07:30 the cron is due again
    const later = protocols.tick(new Date(2026, 4, 6, 7, 30, 0));
    expect(later.some((d) => d.protocol.id === cron.id && d.trigger === "cron")).toBe(true);
    for (let i = 0; i < 50 && protocols.isRunning(cron.id); i++) await Bun.sleep(20);
    expect(mk2.listProtocolRuns({ protocolId: cron.id })).toHaveLength(2);
  });
});

describe("connector tools", () => {
  test("tools accept the wire-shape field names (expr, everyMs, kind, source, timeoutMs)", async () => {
    const proposed = await connectorTool("propose_protocol").run(ctxFor({ kind: "system" }), {
      name: "Wire shape",
      goal: "g",
      kind: "script",
      definition: { kind: "script", source: "console.log(1)", timeoutMs: 5_000 },
      trigger: { type: "cron", expr: "0 8 * * *" },
      policy: "ask",
      touches: [],
      risk_summary: "none",
    });
    expect(proposed.isError).toBeFalsy();
    const saved = mk2.listProtocols({ limit: 100 }).find((p) => p.name === "Wire shape")!;
    const id = saved.id;
    expect(saved.kind).toBe("script");
    expect(saved.definition).toMatchObject({ kind: "script", source: "console.log(1)", timeoutMs: 5_000 });
    expect(saved.trigger).toEqual({ type: "cron", expr: "0 8 * * *" });

    const upd = await connectorTool("update_protocol").run(ctxFor({ kind: "system" }), { id, patch: { trigger: { type: "interval", everyMs: 900_000 } } });
    expect(upd.isError).toBeFalsy();
    expect(mk2.getProtocol(id)!.trigger).toEqual({ type: "interval", everyMs: 900_000 });

    // converting a script to a toolchain through `{steps}` changes kind
    const conv = await connectorTool("update_protocol").run(ctxFor({ kind: "system" }), { id, patch: { definition: { steps: [{ id: "a", tool: "echo", input: { text: "hi" } }] } } });
    expect(conv.isError).toBeFalsy();
    expect(mk2.getProtocol(id)!.kind).toBe("toolchain");
  });

  test("propose_protocol saves a draft with meta, emits the debrief and tells the model to ask", async () => {
    const debriefs: unknown[] = [];
    const off = bus.on("protocol_debrief", (p) => void debriefs.push(p));
    const res = await connectorTool("propose_protocol").run(ctxFor({ kind: "agent", conversationId: "main", turnId: "t1" }), {
      name: "Morning triage",
      goal: "Summarise important mail at 8",
      kind: "toolchain",
      definition: { steps: [{ id: "mail", tool: "gmail_search", input: { q: "is:important newer_than:1d" } }, { id: "sum", agent: { goal: "Summarise {{steps.mail.output}}" } }] },
      trigger: { type: "cron", cron: "0 8 * * 1-5" },
      policy: "auto",
      touches: ["Gmail (read)", "notifications"],
      risk_summary: "Read-only; nothing is sent.",
    });
    off();
    expect(res.isError).toBeFalsy();
    const txt = (res.content[0] as { text: string }).text;
    expect(txt).toContain("Protocol drafted");
    expect(txt).toContain("ask in one line whether to approve");
    const saved = mk2.listProtocols({ status: "draft" }).find((p) => p.name === "Morning triage")!;
    expect(saved.status).toBe("draft");
    expect(saved.createdBy).toBe("agent");
    expect(saved.trigger).toEqual({ type: "cron", expr: "0 8 * * 1-5" });
    expect(saved.policy).toBe("auto");
    expect((saved.definition.meta as { touches: string[]; riskSummary: string }).touches).toEqual(["Gmail (read)", "notifications"]);
    expect(debriefs).toEqual([{ protocolId: saved.id, conversationId: "main" }]);
    const g = globals.find((x) => x.kind === "protocol_debrief");
    expect((g?.data as { protocol: { id: string } }).protocol.id).toBe(saved.id);
  });

  test("propose_protocol rejects an invalid cron with a readable error", async () => {
    const res = await connectorTool("propose_protocol").run(ctxFor({ kind: "system" }), {
      name: "Bad",
      goal: "x",
      kind: "script",
      definition: { code: "console.log(1)" },
      trigger: { type: "cron", cron: "every day" },
      policy: "ask",
      touches: [],
      risk_summary: "none",
    });
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toContain("invalid cron");
  });

  test("set_protocol_status, run_protocol (by name), list_protocols, get_protocol_runs, update_protocol", async () => {
    const p = makeToolchain({ name: "Named Chain", status: "draft", definition: { kind: "toolchain", steps: [{ id: "a", tool: "echo", input: { text: "hi" }, onError: "stop" }] } });
    const st = await connectorTool("set_protocol_status").run(ctxFor({ kind: "system" }), { id: p.id, status: "active" });
    expect(st.isError).toBeFalsy();
    expect(mk2.getProtocol(p.id)!.status).toBe("active");

    const ran = await connectorTool("run_protocol").run(ctxFor({ kind: "agent", conversationId: "main", turnId: "t" }), { idOrName: "named chain" });
    expect(ran.isError).toBeFalsy();
    const payload = (ran.content[0] as { value: { status: string; output: string; trigger: string } }).value;
    expect(payload.status).toBe("succeeded");
    expect(payload.output).toBe("hi");
    expect(payload.trigger).toBe("agent");

    const listed = await connectorTool("list_protocols").run(ctxFor({ kind: "system" }), { status: "active" });
    const rows = (listed.content[0] as { value: { id: string; running: boolean }[] }).value;
    expect(rows.some((r) => r.id === p.id && r.running === false)).toBe(true);

    const runs = await connectorTool("get_protocol_runs").run(ctxFor({ kind: "system" }), { id: p.id, limit: 5 });
    expect((runs.content[0] as { value: { runs: unknown[] } }).value.runs).toHaveLength(1);

    const upd = await connectorTool("update_protocol").run(ctxFor({ kind: "system" }), { id: p.id, patch: { trigger: { type: "interval", everyMinutes: 30 }, name: "Renamed" } });
    expect(upd.isError).toBeFalsy();
    const after = mk2.getProtocol(p.id)!;
    expect(after.name).toBe("Renamed");
    expect(after.trigger).toEqual({ type: "interval", everyMs: 1_800_000 });

    const missing = await connectorTool("run_protocol").run(ctxFor({ kind: "system" }), { idOrName: "does-not-exist" });
    expect(missing.isError).toBe(true);
  });

  test("running/activating is shell-risk (approval-gated); editing an approved definition demotes to draft", async () => {
    expect(connectorTool("run_protocol").risk).toBe("shell");
    expect(connectorTool("set_protocol_status").risk).toBe("shell");
    expect(connectorTool("propose_protocol").risk).toBe("write");
    const p = makeToolchain({ name: "Approved", status: "active", definition: { kind: "toolchain", steps: [{ id: "a", tool: "echo", input: { text: "hi" }, onError: "stop" }] } });
    const upd = await connectorTool("update_protocol").run(ctxFor({ kind: "agent", conversationId: "main", turnId: "t" }), {
      id: p.id,
      patch: { definition: { steps: [{ id: "a", tool: "echo", input: { text: "changed" } }] } },
    });
    expect(upd.isError).toBeFalsy();
    expect(mk2.getProtocol(p.id)!.status).toBe("draft");
    const rename = await connectorTool("update_protocol").run(ctxFor({ kind: "system" }), { id: p.id, patch: { name: "Still draft" } });
    expect(rename.isError).toBeFalsy();
    expect(mk2.getProtocol(p.id)!.status).toBe("draft");
  });
});
