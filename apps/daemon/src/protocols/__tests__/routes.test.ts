// `/api/protocols` routes against the in-memory DB with a fake executor:
// validation (400), 404s, 409 on busy, 202 on run, dry-run, runs, cancel.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";

process.env.JARVIS_DB_PATH = ":memory:";
const DATA = `${process.env.TMPDIR || "/tmp"}/jarvis-test-protocols-routes-${process.pid}`;
process.env.JARVIS_DATA_DIR = DATA;
fs.mkdirSync(DATA, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const mk2 = await import("../../db/repo-mk2");
const protocols = await import("../index");
const router = (await import("../../server/routes/protocols")).default;

let release: (() => void) | null = null;
protocols.setExecutorForTests(async (name, input, _actor, _channel, opts) => {
  if (name === "slow") {
    await new Promise<void>((resolve) => {
      release = resolve;
      opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    return { content: [{ type: "text", text: "slow done" }], isError: !!opts?.signal?.aborted };
  }
  if (name === "echo") return { content: [{ type: "text", text: String((input as { text?: unknown }).text ?? "") }] };
  return { content: [{ type: "text", text: `${name}:${JSON.stringify(input)}` }] };
});

const api = async (method: string, path: string, body?: unknown) => {
  const res = await router.request(path, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
};

beforeAll(async () => {
  await protocols.startProtocols();
});
afterAll(async () => {
  await protocols.stopProtocols();
  fs.rmSync(DATA, { recursive: true, force: true });
});

describe("/api/protocols", () => {
  let id = "";

  test("POST / validates and normalises; GET / lists", async () => {
    const bad = await api("POST", "/", { name: "x", definition: { steps: [] } });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toContain("invalid protocol definition");
    const badCron = await api("POST", "/", { name: "x", definition: { steps: [{ id: "a", tool: "echo" }] }, trigger: { type: "cron", expr: "nope" } });
    expect(badCron.status).toBe(400);
    const notJson = await router.request("/", { method: "POST", body: "{{", headers: { "Content-Type": "application/json" } });
    expect(notJson.status).toBe(400);

    const ok = await api("POST", "/", {
      name: "Hello",
      goal: "say hi",
      definition: { steps: [{ id: "a", tool: "echo", input: { text: "hi {{event.data.who}}" } }, { id: "b", tool: "echo", input: { text: "then {{steps.a.output}}" } }] },
      trigger: { type: "cron", cron: "0 8 * * *" },
    });
    expect(ok.status).toBe(201);
    expect(ok.json.status).toBe("draft");
    expect(ok.json.kind).toBe("toolchain");
    expect(ok.json.trigger).toEqual({ type: "cron", expr: "0 8 * * *" });
    expect(ok.json.running).toBeNull();
    id = ok.json.id;

    const list = await api("GET", "/");
    expect(list.status).toBe(200);
    expect(list.json.some((p: { id: string }) => p.id === id)).toBe(true);
    const filtered = await api("GET", "/?status=active");
    expect(filtered.json.some((p: { id: string }) => p.id === id)).toBe(false);
    expect((await api("GET", "/?status=bogus")).status).toBe(400);
  });

  test("GET /:id, PATCH /:id, POST /:id/status", async () => {
    expect((await api("GET", "/nope")).status).toBe(404);
    const one = await api("GET", `/${id}`);
    expect(one.status).toBe(200);
    expect(one.json.protocol.id).toBe(id);
    expect(one.json.runs).toEqual([]);

    expect((await api("PATCH", `/${id}`, { bogus: 1 })).status).toBe(400);
    expect((await api("PATCH", `/${id}`, {})).status).toBe(400);
    const patched = await api("PATCH", `/${id}`, { name: "Hello v2", trigger: { type: "interval", everyMinutes: 10 }, policy: "auto" });
    expect(patched.status).toBe(200);
    expect(patched.json.name).toBe("Hello v2");
    expect(patched.json.trigger).toEqual({ type: "interval", everyMs: 600_000 });
    expect(patched.json.policy).toBe("auto");

    expect((await api("POST", `/${id}/status`, { status: "nope" })).status).toBe(400);
    const active = await api("POST", `/${id}/status`, { status: "active" });
    expect(active.status).toBe(200);
    expect(active.json.status).toBe("active");
    expect((await api("POST", "/nope/status", { status: "active" })).status).toBe(404);
  });

  test("POST /:id/dry-run resolves inputs without running", async () => {
    const dry = await api("POST", `/${id}/dry-run`, { event: { data: { who: "sir" } } });
    expect(dry.status).toBe(200);
    expect(dry.json.steps[0].resolvedInput).toEqual({ text: "hi sir" });
    expect(dry.json.steps[1].resolvedInput).toEqual({ text: "then {{steps.a.output}}" });
    expect((await api("POST", `/${id}/dry-run`, {})).status).toBe(200);
    expect((await api("POST", `/${id}/dry-run`, { event: "x" })).status).toBe(400);
    expect(mk2.listProtocolRuns({ protocolId: id })).toHaveLength(0);
  });

  test("POST /:id/run → 202 and the run completes; wait=true returns the finished run", async () => {
    const started = await api("POST", `/${id}/run`, { event: { data: { who: "there" } } });
    expect(started.status).toBe(202);
    expect(["queued", "running", "succeeded"]).toContain(started.json.status);
    for (let i = 0; i < 100 && protocols.isRunning(id); i++) await Bun.sleep(10);
    const run = await api("GET", `/runs/${started.json.id}`);
    expect(run.status).toBe(200);
    expect(run.json.status).toBe("succeeded");
    expect(run.json.outputText).toBe("then hi there");
    expect(run.json.log.length).toBeGreaterThan(3);

    const waited = await api("POST", `/${id}/run`, { wait: true });
    expect(waited.status).toBe(200);
    expect(waited.json.status).toBe("succeeded");

    const runs = await api("GET", `/runs?limit=10&protocolId=${id}`);
    expect(runs.json).toHaveLength(2);
    expect((await api("GET", "/runs?status=bogus")).status).toBe(400);
    expect((await api("GET", "/runs/nope")).status).toBe(404);
    expect((await api("POST", "/nope/run", {})).status).toBe(404);
  });

  test("409 while running; cancel; delete removes runs", async () => {
    const slow = await api("POST", "/", { name: "Slow", definition: { steps: [{ id: "s", tool: "slow" }] } });
    const sid = slow.json.id as string;
    const first = await api("POST", `/${sid}/run`, {});
    expect(first.status).toBe(202);
    for (let i = 0; i < 100 && !release; i++) await Bun.sleep(5);
    const second = await api("POST", `/${sid}/run`, {});
    expect(second.status).toBe(409);
    expect(second.json.runId).toBe(first.json.id);

    const cancelled = await api("POST", `/runs/${first.json.id}/cancel`, {});
    expect(cancelled.status).toBe(200);
    expect(cancelled.json.ok).toBe(true);
    expect(cancelled.json.run.status).toBe("cancelled");
    expect((await api("POST", `/runs/${first.json.id}/cancel`, {})).status).toBe(409);
    expect((await api("POST", "/runs/nope/cancel", {})).status).toBe(404);

    const del = await api("DELETE", `/${sid}`);
    expect(del.json).toEqual({ ok: true });
    expect((await api("GET", `/${sid}`)).status).toBe(404);
    expect(mk2.listProtocolRuns({ protocolId: sid })).toHaveLength(0);
    expect((await api("DELETE", `/${sid}`)).status).toBe(404);
  });

  test("archived protocols cannot run (409)", async () => {
    await api("POST", `/${id}/status`, { status: "archived" });
    const res = await api("POST", `/${id}/run`, {});
    expect(res.status).toBe(409);
    expect(res.json.error).toContain("archived");
  });
});
