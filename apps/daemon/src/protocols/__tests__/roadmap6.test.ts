// Roadmap 6: capability library (load/validate/param templating, install →
// draft + debrief), undo-plan recording + rollback order via a fake executor,
// dry-run undo steps, and the deterministic report fallback.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import type { ProtocolDefinition } from "@jarvis/shared";

process.env.JARVIS_DB_PATH = ":memory:";
const DATA = `${process.env.TMPDIR || "/tmp"}/jarvis-test-protocols-r6-${process.pid}`;
process.env.JARVIS_DATA_DIR = DATA;
fs.mkdirSync(DATA, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const mk2 = await import("../../db/repo-mk2");
const { bus } = await import("../../core/bus");
const protocols = await import("../index");
const { protocolsConnector } = await import("../connector");
const router = (await import("../../server/routes/protocols")).default;

const app = new Hono();
app.route("/api/protocols", router);
const post = (url: string, body: unknown = {}) => app.request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const calls: { name: string; input: unknown }[] = [];
const failing = new Set<string>();
beforeAll(() => {
  protocols.setExecutorForTests(async (name, input) => {
    calls.push({ name, input });
    if (failing.has(name)) return { content: [{ type: "text", text: `${name} failed` }], isError: true, summary: `${name} failed` };
    return { content: [{ type: "text", text: `${name}:${JSON.stringify(input)}` }], summary: `${name} ok` };
  });
});
afterAll(() => {
  protocols.setExecutorForTests(null);
  fs.rmSync(DATA, { recursive: true, force: true });
});

describe("capability library", () => {
  test("loads the six built-in templates and they validate", () => {
    const list = protocols.listCapabilities();
    expect(list.map((t) => t.id).sort()).toEqual(["daily-brief", "deal-chaser", "deploy-and-monitor", "morning-inbox-triage", "watch-competitor", "weekly-review"]);
    for (const t of list) expect(t.report).toBeBoolean();
  });

  test("invalid templates are skipped; parseTemplate reports issues", () => {
    const dir = path.join(DATA, "lib");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "bad.json"), JSON.stringify({ id: "Bad ID", name: "x", goal: "y", definition: {} }));
    fs.writeFileSync(path.join(dir, "ok.json"), JSON.stringify({ id: "ok", name: "Ok", goal: "g", definition: { steps: [{ id: "a", tool: "echo", input: { n: "{{params.n}}" } }] }, params: [{ key: "n", label: "N", default: 3 }] }));
    const loaded = protocols.loadLibrary(dir);
    expect(loaded.map((t) => t.id)).toEqual(["ok"]);
    expect(() => protocols.parseTemplate({ id: "ok", name: "Ok", goal: "g", definition: { steps: [] } })).toThrow(protocols.ProtocolValidationError);
  });

  test("renderParams: whole-string placeholder keeps the param type, inline interpolates, other {{…}} untouched", () => {
    const out = protocols.renderParams<unknown>({ a: "{{params.n}}", b: "x {{params.n}} {{steps.a.output}}", c: ["{{ params.s }}"], d: 1 }, { n: 5, s: "yo" });
    expect(out).toEqual({ a: 5, b: "x 5 {{steps.a.output}}", c: ["yo"], d: 1 });
  });

  test("resolveParams: defaults, overrides, unknown keys rejected", () => {
    const t = protocols.getCapability("daily-brief")!;
    expect(protocols.resolveParams(t, {}).stories).toBe(5);
    expect(protocols.resolveParams(t, { stories: 9 }).stories).toBe(9);
    expect(() => protocols.resolveParams(t, { nope: 1 })).toThrow(/unknown param/);
  });

  test("install → draft protocol with rendered params, meta and report flag; debrief broadcast", async () => {
    const seen: unknown[] = [];
    const off = bus.on("protocol_debrief", (data: unknown) => void seen.push(data));
    const { protocol } = protocols.installCapability("daily-brief", { params: { location: "Boston", stories: 3 } });
    expect(protocol.status).toBe("draft");
    expect(protocol.report).toBe(false);
    expect(protocol.trigger).toEqual({ type: "cron", expr: "30 7 * * *" });
    const def = protocol.definition as Extract<typeof protocol.definition, { kind: "toolchain" }>;
    expect((def.steps[0] as { input: Record<string, unknown> }).input.location).toBe("Boston");
    expect((def.steps[1] as { input: Record<string, unknown> }).input.limit).toBe(3);
    expect(def.meta?.templateId).toBe("daily-brief");
    expect(mk2.getProtocol(protocol.id)?.report).toBe(false);
    const triage = protocols.installCapability("morning-inbox-triage");
    expect(mk2.getProtocol(triage.protocol.id)?.report).toBe(true);
    off();
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(() => protocols.installCapability("nope")).toThrow(/no capability template/);
  });

  test("tools: list_capabilities + install_capability; routes: GET library, POST install", async () => {
    const tools = Object.fromEntries(protocolsConnector.tools({} as never).map((t) => [t.name, t]));
    const ctx = { actor: { kind: "user" }, log() {} } as never;
    const listed = await tools.list_capabilities!.run(ctx, {});
    expect((listed.content[0] as { value: unknown[] }).value).toHaveLength(6);
    const installed = await tools.install_capability!.run(ctx, { id: "weekly-review", params: { events: 7 } });
    expect(installed.isError).toBeFalsy();
    expect((installed.content[0] as { text: string }).text).toContain("Protocol drafted");
    const bad = await tools.install_capability!.run(ctx, { id: "weekly-review", params: { zzz: 1 } });
    expect(bad.isError).toBe(true);

    const lib = await app.request("/api/protocols/library");
    expect(lib.status).toBe(200);
    expect(((await lib.json()) as unknown[]).length).toBe(6);
    const res = await post("/api/protocols/library/deal-chaser/install", { params: { staleDays: 3 } });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { protocol: { status: string; definition: { steps: { agent?: { goal: string } }[] } } };
    expect(body.protocol.status).toBe("draft");
    expect(body.protocol.definition.steps[1]!.agent!.goal).toContain("older than 3 days");
    expect((await post("/api/protocols/library/missing/install")).status).toBe(404);
  });
});

describe("undo plan + rollback", () => {
  const def = {
    kind: "toolchain" as const,
    steps: [
      { id: "a", tool: "mk_a", input: { v: 1 }, undo: { tool: "rm_a", input: { from: "{{output}}" } } },
      { id: "b", tool: "mk_b", input: { v: "{{steps.a.output}}" }, undo: { tool: "rm_b", input: { ref: "{{steps.a.output}}", mine: "{{output}}" } } },
      { id: "c", tool: "noop", input: {} },
    ],
  } as unknown as ProtocolDefinition;

  test("runner records the undo plan newest-first with {{output}} rendered", async () => {
    const p = mk2.createProtocol({ name: "Undoable", definition: def });
    const run = await protocols.runProtocol(p.id);
    expect(run.status).toBe("succeeded");
    expect(run.undoPlan?.map((u) => u.step)).toEqual(["b", "a"]);
    expect(run.undoPlan![1]!.input).toEqual({ from: 'mk_a:{"v":1}' });
    expect((run.undoPlan![0]!.input as { ref: string }).ref).toBe('mk_a:{"v":1}');
    expect(run.log.some((l) => l.message.startsWith("undo recorded: rm_a"))).toBe(true);
  });

  test("a failed step keeps the undo plan of the steps that did succeed", async () => {
    failing.add("mk_b");
    const p = mk2.createProtocol({ name: "Half", definition: def });
    const run = await protocols.runProtocol(p.id);
    failing.delete("mk_b");
    expect(run.status).toBe("failed");
    expect(run.undoPlan?.map((u) => u.step)).toEqual(["a"]);
  });

  test("rollback executes undo calls in reverse order through the executor, logs, marks done; second rollback refused", async () => {
    const p = mk2.createProtocol({ name: "Rollback", definition: def });
    const run = await protocols.runProtocol(p.id);
    calls.length = 0;
    const res = await protocols.rollbackRun(run.id);
    expect(calls.map((c) => c.name)).toEqual(["rm_b", "rm_a"]);
    expect(res.executed).toBe(2);
    expect(res.failed).toBe(0);
    const after = mk2.getProtocolRun(run.id)!;
    expect(after.undoPlan!.every((u) => u.done && u.ok)).toBe(true);
    expect(after.log.filter((l) => l.message.startsWith("↶ ")).map((l) => l.step)).toEqual(["b", "a"]);
    expect(after.log.at(-1)!.message).toBe("rollback finished: 2 ok, 0 failed");
    await expect(protocols.rollbackRun(run.id)).rejects.toThrow(/already rolled back/);
    await expect(protocols.rollbackRun("nope")).rejects.toThrow(protocols.ProtocolNotFoundError);
  });

  test("rollback with no plan → 409 via route; failed undo → 207 and isError on the tool", async () => {
    const plain = mk2.createProtocol({ name: "Plain", definition: { kind: "toolchain", steps: [{ id: "x", tool: "noop", input: {} }] } as unknown as ProtocolDefinition });
    const r1 = await protocols.runProtocol(plain.id);
    expect((await post(`/api/protocols/runs/${r1.id}/rollback`)).status).toBe(409);

    const p = mk2.createProtocol({ name: "Rollback2", definition: def });
    const run = await protocols.runProtocol(p.id);
    failing.add("rm_a");
    const res = await post(`/api/protocols/runs/${run.id}/rollback`);
    failing.delete("rm_a");
    expect(res.status).toBe(207);
    const body = (await res.json()) as { failed: number; steps: { step: string; ok?: boolean }[] };
    expect(body.failed).toBe(1);
    expect(body.steps.find((s) => s.step === "a")!.ok).toBe(false);

    const tools = Object.fromEntries(protocolsConnector.tools({} as never).map((t) => [t.name, t]));
    expect(tools.rollback_protocol_run!.risk).toBe("shell");
    const r3 = await protocols.runProtocol(mk2.createProtocol({ name: "Rollback3", definition: def }).id);
    failing.add("rm_b");
    const out = await tools.rollback_protocol_run!.run({ actor: { kind: "user" }, log() {} } as never, { runId: r3.id });
    failing.delete("rm_b");
    expect(out.isError).toBe(true);
  });

  test("dry run shows undo steps with the output placeholder", () => {
    const p = mk2.createProtocol({ name: "Dry", definition: def });
    const d = protocols.dryRun(p.id);
    expect(d.steps[0]!.undo).toEqual({ tool: "rm_a", input: { from: "{{steps.a.output}}" } });
    expect(d.steps[1]!.undo!.input).toEqual({ ref: "{{steps.a.output}}", mine: "{{steps.b.output}}" });
    expect(d.steps[2]!.undo).toBeUndefined();
  });

  test("POST / and PATCH accept `report`; GET run returns reportText + undoPlan", async () => {
    const created = await post("/api/protocols", { name: "Rep", definition: def, report: true });
    expect(created.status).toBe(201);
    const p = (await created.json()) as { id: string; report: boolean };
    expect(p.report).toBe(true);
    const patched = await app.request(`/api/protocols/${p.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ report: false }) });
    expect(((await patched.json()) as { report: boolean }).report).toBe(false);
    const run = await protocols.runProtocol(p.id);
    const got = (await (await app.request(`/api/protocols/runs/${run.id}`)).json()) as { reportText: string | null; undoPlan: unknown[] };
    expect(got.reportText).toBeNull();
    expect(got.undoPlan).toHaveLength(2);
  });
});

describe("run reports", () => {
  test("fallback composer is deterministic, ≤ 60 words, mentions status/steps/error", () => {
    const run = {
      id: "r", protocolId: "p", status: "failed" as const, trigger: "manual", startedAt: 1_000, finishedAt: 4_200, createdAt: 0, outputText: "hello\nworld", error: 'step "b" failed: boom',
      undoPlan: null, reportText: null,
      log: [
        { at: 1, level: "info" as const, message: 'step "a" ok (3 ms)', step: "a" },
        { at: 2, level: "error" as const, message: 'step "b" failed (1 ms): boom', step: "b" },
      ],
    };
    const text = protocols.composeReportFallback({ name: "Rep" }, run);
    expect(text).toBe('"Rep" failed in 3s. 1 step ok, failed: b. Error: step "b" failed: boom');
    expect(text.split(" ").length).toBeLessThanOrEqual(60);
    expect(protocols.clampWords(Array(80).fill("w").join(" ")).split(" ")).toHaveLength(60);
  });

  test("a report:true protocol stores report_text after the run (no provider → fallback) and the run is returned with it", async () => {
    const p = mk2.createProtocol({ name: "Reported", definition: { kind: "toolchain", steps: [{ id: "x", tool: "noop", input: {} }] } as unknown as ProtocolDefinition, report: true });
    const run = await protocols.runProtocol(p.id);
    expect(run.reportText).toMatch(/^"Reported" succeeded/);
    expect(mk2.getProtocolRun(run.id)!.reportText).toBe(run.reportText);
    const flagOff = await protocols.runProtocol(mk2.createProtocol({ name: "Quiet", definition: { kind: "toolchain", steps: [{ id: "x", tool: "noop", input: {} }] } as unknown as ProtocolDefinition }).id);
    expect(flagOff.reportText).toBeNull();
  });
});
