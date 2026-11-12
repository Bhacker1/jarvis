// Regression (2026-11-12, item 6): "Luke & Alex gate (no-model check)" and "Inbox watch:
// Luke & Alex auto-reply" were paused via set_protocol_status and showed as active again
// minutes later. No daemon code path may flip a paused protocol back to active: only an
// explicit status change does, and every status change is recorded with who made it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";

process.env.JARVIS_DB_PATH = ":memory:";
const DATA = `${process.env.TMPDIR || "/tmp"}/jarvis-test-protocols-paused-${process.pid}`;
process.env.JARVIS_DATA_DIR = DATA;
fs.mkdirSync(DATA, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const mk2 = await import("../../db/repo-mk2");
const host = await import("../../core/host");
const { bus } = await import("../../core/bus");
const protocols = await import("../index");
const { protocolsConnector } = await import("../connector");
const router = (await import("../../server/routes/protocols")).default;

protocols.setExecutorForTests(async (name) => ({ content: [{ type: "text", text: `${name} ok` }] }));
protocols.setAgentTurnForTests(async () => ({ status: "succeeded", text: "agent ok" }));

const tool = (name: string) => protocolsConnector.tools(host.makeConnectorContext("protocols")).find((t) => t.name === name)!;
const mainAgent = host.makeToolContext({ kind: "agent", conversationId: "main", turnId: "t1" }, "web");

let gate: ReturnType<typeof mk2.createProtocol>;
let inbox: ReturnType<typeof mk2.createProtocol>;

beforeAll(async () => {
  gate = mk2.createProtocol({
    name: "Luke & Alex gate (no-model check)",
    definition: { kind: "toolchain", steps: [{ id: "read", tool: "read_recent_messages", input: { sinceHours: 0.3 }, onError: "stop" }] },
    trigger: { type: "interval", everyMs: 60_000 },
    policy: "auto",
    status: "active",
  });
  inbox = mk2.createProtocol({
    name: "Inbox watch: Luke & Alex auto-reply",
    definition: { kind: "toolchain", steps: [{ id: "agent", agent: { goal: "reply to Luke and Alex" }, onError: "stop" }] },
    trigger: { type: "manual" },
    policy: "auto",
    status: "active",
  });
  // What the agent did at 12:56:09 UTC.
  for (const id of [gate.id, inbox.id]) {
    const r = await tool("set_protocol_status").run(mainAgent, { id, status: "paused" });
    expect(r.isError).toBeFalsy();
  }
});

afterAll(async () => {
  await protocols.stopProtocols();
  protocols.setExecutorForTests(null);
  protocols.setAgentTurnForTests(null);
  fs.rmSync(DATA, { recursive: true, force: true });
});

const statusOf = (id: string) => mk2.getProtocol(id)!.status;
const bothPaused = () => {
  expect(statusOf(gate.id)).toBe("paused");
  expect(statusOf(inbox.id)).toBe("paused");
};

describe("a paused protocol stays paused", () => {
  test("scheduler ticks never fire it, however overdue", () => {
    const due = protocols.tick(new Date(Date.now() + 60 * 60_000));
    expect(due.map((d) => d.protocol.id)).not.toContain(gate.id);
    expect(mk2.listProtocolRuns({ protocolId: gate.id })).toEqual([]);
    bothPaused();
  });

  test("events (including protocol.finished / protocol.failed) never fire it", () => {
    for (const type of ["protocol.finished", "protocol.failed", "imessage.received", "pulse.heartbeat"]) {
      bus.emit("event_emitted", { event: { id: `e-${type}`, type, title: type, source: "test", urgency: "low", at: Date.now(), data: { protocolId: "other" }, fingerprint: type, handledAt: null } as never });
    }
    expect(protocols.protocolsForEvent(mk2.listActiveProtocols(), { id: "x", type: "protocol.finished", title: "", source: "t", urgency: "low", at: 0, data: {}, fingerprint: "x", handledAt: null } as never).map((p) => p.id)).not.toContain(gate.id);
    bothPaused();
  });

  test("restart hooks (stop/start protocols, stale-run cleanup) leave it paused", async () => {
    await protocols.startProtocols();
    await protocols.stopProtocols();
    await protocols.startProtocols();
    bothPaused();
  });

  test("a manual run (run_protocol / Run now) runs it once and leaves it paused — incl. agent-step meta writes", async () => {
    const { done } = protocols.startRun(inbox.id, { trigger: "manual" });
    const run = await done;
    expect(run.status).toBe("succeeded");
    expect((mk2.getProtocol(inbox.id)!.definition.meta as { conversationId?: string } | undefined)?.conversationId).toBeTruthy(); // the runner wrote the definition
    const { done: d2 } = protocols.startRun(gate.id, { trigger: "manual" });
    expect((await d2).status).toBe("succeeded");
    bothPaused();
  });

  test("editing (PATCH from the UI, update_protocol from the agent) never re-activates; status cannot be PATCHed", async () => {
    const res = await router.request(`/${gate.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Luke & Alex gate (no-model check)", trigger: { type: "interval", everyMs: 120_000 }, report: true }) });
    expect(res.status).toBe(200);
    const bad = await router.request(`/${gate.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "active" }) });
    expect(bad.status).toBe(400);
    await tool("update_protocol").run(mainAgent, { id: inbox.id, patch: { goal: "reply to Luke and Alex (paused)" } });
    bothPaused();
    // Changing the definition sends an approved protocol back to draft — never to active.
    await tool("update_protocol").run(mainAgent, { id: gate.id, patch: { definition: { kind: "toolchain", steps: [{ id: "read", tool: "read_recent_messages", input: { sinceHours: 0.5 } }] } } });
    expect(statusOf(gate.id)).toBe("draft");
    expect(protocols.tick(new Date(Date.now() + 2 * 60 * 60_000)).map((d) => d.protocol.id)).not.toContain(gate.id);
  });

  test("every status change is logged with who made it; the API records the client", async () => {
    const log = mk2.listProtocolStatusChanges(inbox.id);
    expect(log.map((c) => [c.from, c.to])).toEqual([["active", "paused"]]);
    expect(log[0]!.via).toBe("tool:set_protocol_status agent:main");

    const res = await router.request(`/${inbox.id}/status`, { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0 (Macintosh) ControlCenter" }, body: JSON.stringify({ status: "active" }) });
    expect(res.status).toBe(200);
    const latest = mk2.listProtocolStatusChanges(inbox.id)[0]!;
    expect(latest).toMatchObject({ from: "paused", to: "active", via: "api (Mozilla/5.0 (Macintosh) ControlCenter)" });
    const detail = (await (await router.request(`/${inbox.id}`)).json()) as { statusHistory: { via: string }[] };
    expect(detail.statusHistory.map((c) => c.via)).toEqual(["api (Mozilla/5.0 (Macintosh) ControlCenter)", "tool:set_protocol_status agent:main"]);
    // Gate: paused → draft (definition edit) is attributed too.
    expect(mk2.listProtocolStatusChanges(gate.id)[0]).toMatchObject({ from: "paused", to: "draft", via: "tool:update_protocol agent:main (definition changed)" });
  });
});
