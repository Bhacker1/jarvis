// `/api/calls` routes against the in-memory DB with fake deps: validation (400),
// 404 on unknown ids, 409 on wrong state / not placed, the answer → say → hangup
// flow, GET list/limit, and the test call.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";

process.env.JARVIS_DB_PATH = ":memory:";
const DATA = `${process.env.TMPDIR || "/tmp"}/jarvis-test-calls-routes-${process.pid}`;
process.env.JARVIS_DATA_DIR = DATA;
fs.mkdirSync(DATA, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const calls = await import("../index");
const router = (await import("../../server/routes/calls")).default;

let quiet = false;
let replyText = "Right away, sir.";
let now = 1_700_000_000_000;
beforeEach(() => {
  quiet = false;
  replyText = "Right away, sir.";
  calls.__resetCallsForTests();
  calls.__setCallDepsForTests({
    now: () => now,
    setTimeout: () => ({}),
    clearTimeout: () => {},
    sendPush: async () => {},
    subscriptionCount: () => 1,
    runTurn: async () => ({ status: "succeeded", text: replyText }),
    isQuietHours: async () => quiet,
    settings: () => ({ enabled: true, backend: "auto", to: "", from: "", publicBaseUrl: "", voice: "kokoro", twilioVoice: "Polly.Brian-Neural", maxMinutes: 5, allowDuringQuiet: false, onHighUrgency: true, ownerPhone: "+18605108692", bland: { voice: "oscar", maxMinutes: 2, maxPerHour: 3, maxPerDay: 8, from: "" } }),
    broadcast: () => {},
    emitEvent: () => {},
    blandApiKey: () => null,
  });
});
afterAll(() => {
  calls.__resetCallsForTests();
  calls.__setCallDepsForTests(null);
  fs.rmSync(DATA, { recursive: true, force: true });
});

const api = async (method: string, path: string, body?: unknown) => {
  const res = await router.request(path, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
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

describe("/api/calls", () => {
  test("POST / validates the body", async () => {
    expect((await api("POST", "/", {})).status).toBe(400);
    expect((await api("POST", "/", { message: "" })).status).toBe(400);
    expect((await api("POST", "/", { message: "x".repeat(2001) })).status).toBe(400);
    expect((await api("POST", "/", { message: "ok", urgency: "urgent" })).status).toBe(400);
    expect((await api("POST", "/", { message: "ok", interactive: "yes" })).status).toBe(400);
    const notJson = await api("POST", "/", "{{");
    expect(notJson.status).toBe(400);
    expect(notJson.json.error).toBe("body must be JSON");
  });

  test("POST / places a call; GET / and GET /:id return it", async () => {
    const r = await api("POST", "/", { message: "  Your car is ready  ", urgency: "high", interactive: false });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, backend: "pwa", status: "ringing", note: null });
    expect(typeof r.json.callId).toBe("string");
    expect(r.json.call.message).toBe("Your car is ready");
    expect(r.json.call.interactive).toBe(false);

    const list = await api("GET", "/?limit=1");
    expect(list.status).toBe(200);
    expect(list.json.length).toBe(1);
    expect(list.json[0].id).toBe(r.json.callId);
    expect((await api("GET", "/?limit=abc")).status).toBe(200);

    const one = await api("GET", `/${r.json.callId}`);
    expect(one.status).toBe(200);
    expect(one.json.status).toBe("ringing");
    expect((await api("GET", "/does-not-exist")).status).toBe(404);
  });

  test("UI-placed calls are not blocked by quiet hours; the busy case answers 409", async () => {
    quiet = true;
    const first = await api("POST", "/", { message: "one" });
    expect(first.status).toBe(200);
    const second = await api("POST", "/", { message: "two" });
    expect(second.status).toBe(409);
    expect(second.json).toMatchObject({ ok: false, reason: "busy", status: "busy" });
  });

  test("answer → say → hangup flow with transcript; wrong-state transitions are 409", async () => {
    const placed = await api("POST", "/", { message: "Dinner is ready" });
    const id = placed.json.callId as string;

    expect((await api("POST", `/${id}/say`, { text: "hi" })).status).toBe(409);
    expect((await api("POST", "/nope/answer")).status).toBe(404);

    now += 3_000;
    const answered = await api("POST", `/${id}/answer`);
    expect(answered.status).toBe(200);
    expect(answered.json.opening).toBe("Dinner is ready.");
    expect(answered.json.call.status).toBe("in-progress");
    expect((await api("POST", `/${id}/answer`)).status).toBe(409);

    expect((await api("POST", `/${id}/say`, {})).status).toBe(400);
    expect((await api("POST", `/${id}/say`, { text: "   " })).status).toBe(400);
    const said = await api("POST", `/${id}/say`, { text: "Coming down now" });
    expect(said.status).toBe(200);
    expect(said.json).toMatchObject({ ok: true, reply: "Right away, sir.", hangup: false });
    expect(said.json.call.transcript.map((t: { role: string }) => t.role)).toEqual(["assistant", "user", "assistant"]);

    replyText = "Enjoy your meal. [HANGUP]";
    now += 10_000;
    const bye = await api("POST", `/${id}/say`, { text: "thanks, bye" });
    expect(bye.json).toMatchObject({ ok: true, reply: "Enjoy your meal.", hangup: true });
    expect(bye.json.call.status).toBe("completed");
    expect(bye.json.call.durationSec).toBe(10);

    // hangup on a completed call is idempotent
    const hung = await api("POST", `/${id}/hangup`, { reason: "late" });
    expect(hung.status).toBe(200);
    expect(hung.json.call.status).toBe("completed");
    expect((await api("POST", `/${id}/hangup`, { reason: "x".repeat(201) })).status).toBe(400);
  });

  test("decline while ringing; hangup with no body while ringing", async () => {
    const a = await api("POST", "/", { message: "a" });
    const declined = await api("POST", `/${a.json.callId}/decline`);
    expect(declined.status).toBe(200);
    expect(declined.json.call.status).toBe("declined");
    expect((await api("POST", "/missing/decline")).status).toBe(404);

    const b = await api("POST", "/", { message: "b" });
    const hung = await api("POST", `/${b.json.callId}/hangup`);
    expect(hung.status).toBe(200);
    expect(hung.json.call.status).toBe("declined");
  });

  test("POST /test places the canned test call", async () => {
    const r = await api("POST", "/test");
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
    expect(r.json.call.message).toBe(calls.TEST_CALL_MESSAGE);
  });
});
