// Bland backend against the in-memory DB with a fake clock and a fake `fetch`
// dep that records every request and answers canned JSON (nothing reaches
// api.bland.ai): backend resolution + auto-dial guard, the exact POST body,
// key redaction, rate limits, the low-balance fallback, status mapping +
// polling (incl. the deadline), get_call, callForHighUrgency dedupe, and readiness.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import type { CallRecord } from "@jarvis/shared";

process.env.JARVIS_DB_PATH = ":memory:";
const DATA = `${process.env.TMPDIR || "/tmp"}/jarvis-test-calls-bland-${process.pid}`;
process.env.JARVIS_DATA_DIR = DATA;
fs.mkdirSync(DATA, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const mk2 = await import("../../db/repo-mk2");
const repo = await import("../../db/repo");
const { setSecret } = await import("../../secrets");
const calls = await import("../index");
const bland = await import("../bland");
const { callsReadiness, callsConnector } = await import("../connector");
const { fakeCtx } = await import("../../channels/__tests__/_fake-ctx");
type CallsSettings = import("../../server/routes/settings").CallsSettings;

const FAKE_KEY = "fake-bland-key-not-real-0000";
const MIN = 60_000;
const OWNER = "+18605108692";
/** Far past every other calls test's fake clock, so their rows never count here. */
const BASE = 2_000_000_000_000;

// ---------------------------------------------------------------------------
// fakes
// ---------------------------------------------------------------------------

class FakeClock {
  t = BASE;
  private seq = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();
  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.timers.set(id, { at: this.t + ms, fn });
    return id;
  };
  clearTimeout = (h: unknown): void => {
    this.timers.delete(h as number);
  };
  async advance(ms: number) {
    const target = this.t + ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, x]) => x.at <= target).sort((a, b) => a[1].at - b[1].at);
      if (!due.length) break;
      const [id, x] = due[0]!;
      this.timers.delete(id);
      this.t = Math.max(this.t, x.at);
      x.fn();
      await Promise.resolve();
    }
    this.t = target;
  }
  pending() {
    return this.timers.size;
  }
}

interface Req {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

const clock = new FakeClock();
let requests: Req[];
let pushes: unknown[];
let broadcasts: CallRecord[];
let notices: string[];
let apiKey: string | null;
let settings: CallsSettings;
let balance: number;
let createReply: () => Response;
let detailsReply: () => Response;

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

async function fakeFetch(url: string, init: RequestInit): Promise<Response> {
  const method = init.method ?? "GET";
  const headers = Object.fromEntries(new Headers(init.headers).entries());
  const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
  requests.push({ method, url, headers, body });
  if (method === "GET" && url === `${bland.BLAND_API_BASE}/me`) return json({ status: "success", billing: { current_balance: balance, refill_to: null }, total_calls: 3 });
  if (method === "POST" && url === `${bland.BLAND_API_BASE}/calls`) return createReply();
  if (method === "GET" && url.startsWith(`${bland.BLAND_API_BASE}/calls/`)) return detailsReply();
  return json({ error: "not found" }, 404);
}

function install() {
  requests = [];
  pushes = [];
  broadcasts = [];
  notices = [];
  apiKey = FAKE_KEY;
  balance = 1.94;
  let n = 0;
  createReply = () => json({ status: "success", message: "Call successfully queued.", call_id: `bland-call-${++n}`, batch_id: null });
  detailsReply = () => json({ queue_status: "allocated", completed: false });
  settings = {
    enabled: true,
    backend: "auto",
    to: "",
    from: "",
    publicBaseUrl: "",
    voice: "kokoro",
    twilioVoice: "Polly.Brian-Neural",
    maxMinutes: 5,
    allowDuringQuiet: false,
    onHighUrgency: true,
    ownerPhone: OWNER,
    bland: { voice: bland.BLAND_DEFAULT_VOICE, maxMinutes: 2, maxPerHour: 3, maxPerDay: 8, from: "" },
  };
  calls.__setCallDepsForTests({
    now: () => clock.t,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    sendPush: async (p) => void pushes.push(p),
    subscriptionCount: () => 1,
    runTurn: async () => ({ status: "succeeded", text: "ok" }),
    isQuietHours: async () => false,
    settings: () => settings,
    broadcast: (rec) => void broadcasts.push(rec),
    emitEvent: () => {},
    blandApiKey: () => apiKey,
    fetch: fakeFetch,
    notify: async (t) => void notices.push(t),
  });
}

/** Let the fetch/await chains settle (real macrotask; the fake clock does not move). */
const flush = () => new Promise((r) => setTimeout(r, 0));

/** Advance the fake clock one poll interval at a time, letting each poll finish. */
async function poll(times = 1) {
  for (let i = 0; i < times; i++) {
    await clock.advance(bland.BLAND_POLL_INTERVAL_MS);
    await flush();
  }
}

const ok = (r: Awaited<ReturnType<typeof calls.placeCall>>): CallRecord => {
  if (!r.ok) throw new Error(`expected ok, got ${r.reason}`);
  return r.call;
};

beforeEach(() => {
  clock.t += 2 * 24 * 60 * MIN; // every test starts outside the previous one's rate-limit windows
  install();
});
afterEach(() => {
  calls.__resetCallsForTests();
});
afterAll(() => {
  calls.__setCallDepsForTests(null);
  client.sqlite.query("DELETE FROM calls WHERE started_at >= ?").run(BASE);
  repo.deleteSetting("calls.bland.lowBalanceNotifiedAt");
  fs.rmSync(DATA, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------

describe("backend resolution", () => {
  test("resolveBackend: bland only with a key; twilio and pwa stay pwa", () => {
    const s = (backend: CallsSettings["backend"]) => ({ ...settings, backend });
    expect(calls.resolveBackend(undefined, s("auto"), true)).toBe("bland");
    expect(calls.resolveBackend(undefined, s("auto"), false)).toBe("pwa");
    expect(calls.resolveBackend(undefined, s("bland"), false)).toBe("pwa");
    expect(calls.resolveBackend(undefined, s("bland"), true)).toBe("bland");
    expect(calls.resolveBackend(undefined, s("twilio"), true)).toBe("pwa");
    expect(calls.resolveBackend(undefined, s("pwa"), true)).toBe("pwa");
    expect(calls.resolveBackend("pwa", s("auto"), true)).toBe("pwa");
  });

  test("auto-dial guard: pulse at normal urgency rings the PWA without touching Bland; agent dials Bland", async () => {
    const pulse = ok(await calls.placeCall({ message: "Build finished", urgency: "normal", source: "pulse" }));
    expect(pulse.backend).toBe("pwa");
    expect(requests).toEqual([]);
    expect(pushes.length).toBe(1);
    calls.__resetCallsForTests();

    const agent = ok(await calls.placeCall({ message: "Build finished", urgency: "normal", source: "agent" }));
    expect(agent.backend).toBe("bland");
    expect(requests.map((r) => r.method)).toEqual(["GET", "POST"]);
  });
});

describe("placing a Bland call", () => {
  test("GET /me then POST /calls with exactly the documented body; row is bland/ringing; nothing on the WS", async () => {
    const call = ok(await calls.placeCall({ message: "The server is down", urgency: "high", source: "agent" }));
    expect(requests.map((r) => [r.method, r.url])).toEqual([
      ["GET", "https://api.bland.ai/v1/me"],
      ["POST", "https://api.bland.ai/v1/calls"],
    ]);
    for (const r of requests) expect(r.headers.authorization).toBe(FAKE_KEY);
    const body = requests[1]!.body!;
    expect(Object.keys(body).sort()).toEqual(["first_sentence", "interruptibility", "max_duration", "phone_number", "record", "task", "temperature", "voice", "voicemail", "wait_for_greeting"]);
    expect(body).toMatchObject({
      phone_number: OWNER,
      first_sentence: "JARVIS here, sir. The server is down.",
      voice: bland.BLAND_DEFAULT_VOICE,
      max_duration: 2, // min(calls.maxMinutes 5, calls.bland.maxMinutes 2)
      wait_for_greeting: true,
      record: false,
      interruptibility: 1,
      temperature: 0.8,
      voicemail: { action: "leave_message" },
    });
    expect(body.task).toContain("The server is down");
    expect((body.voicemail as { message: string }).message).toContain("The server is down");

    expect(call).toMatchObject({ backend: "bland", status: "ringing", to: OWNER, providerCallId: "bland-call-1" });
    expect(mk2.getCall(call.id)).toMatchObject({ backend: "bland", status: "ringing", providerCallId: "bland-call-1" });
    expect(calls.activeCallIds()).toEqual([call.id]);
    expect(broadcasts).toEqual([]);
    expect(pushes).toEqual([]);
    // a live Bland call cannot be driven from the app
    expect(() => calls.answerCall(call.id)).toThrow(/placed through Bland/);
    expect(() => calls.hangupCall(call.id)).toThrow(calls.CallError);

    calls.__resetCallsForTests();
    settings.bland.from = "+15550001111";
    requests = [];
    ok(await calls.placeCall({ message: "Again", source: "agent" }));
    expect(requests[1]!.body!.from).toBe("+15550001111");
  });

  test("the API key never reaches logs, rows or notices (even when Bland echoes it back)", async () => {
    const captured: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      spyOn(console, m).mockImplementation((...a: unknown[]) => void captured.push(a.map((x) => (typeof x === "string" ? x : Bun.inspect(x))).join(" "))),
    );
    try {
      // The echoed key straddles the 300-char clip boundary: redaction must run before clipping.
      createReply = () => json({ status: "error", message: `${"x".repeat(280)}${FAKE_KEY}`, errors: [`key ${FAKE_KEY} rejected`] }, 401);
      const fallback = await calls.placeCall({ message: "Door left open", urgency: "high", source: "agent" });
      expect(fallback.ok).toBe(true);
      if (fallback.ok) {
        expect(fallback.call.backend).toBe("pwa");
        expect(fallback.note).toContain("<redacted>");
      }
      const failedRow = mk2.listCalls({ limit: 10 }).find((c) => c.backend === "bland" && c.status === "failed")!;
      expect(failedRow.error).toContain("HTTP 401");
      expect(failedRow.error).toContain("<redacted>");
      calls.__resetCallsForTests();

      createReply = () => json({ status: "success", call_id: "bland-ok", batch_id: null });
      detailsReply = () => json({ status: "error", message: `bad key ${FAKE_KEY}` }, 403);
      const live = ok(await calls.placeCall({ message: "Door left open", urgency: "high", source: "agent" }));
      await poll(2);
      detailsReply = () => json({ completed: true, status: "completed", answered_by: "human", corrected_duration: "12", summary: "Delivered." });
      await poll(1);
      expect(mk2.getCall(live.id)?.status).toBe("completed");
      await flush();
    } finally {
      for (const s of spies) s.mockRestore();
    }
    const keyPrefix = FAKE_KEY.slice(0, 8);
    expect(captured.length).toBeGreaterThan(0);
    expect(captured.join("\n")).not.toContain(keyPrefix);
    expect(JSON.stringify(mk2.listCalls({ limit: 500 }))).not.toContain(keyPrefix);
    expect(notices.length).toBeGreaterThan(0);
    expect(notices.join("\n")).not.toContain(keyPrefix);
  });

  test("rate limits come from the DB: the 4th call in an hour is refused with no request and no row", async () => {
    const seed = (ago: number) => mk2.createCall({ backend: "bland", status: "completed", message: "seed", startedAt: clock.t - ago });
    seed(10 * MIN);
    seed(20 * MIN);
    seed(61 * MIN); // outside the hour window
    ok(await calls.placeCall({ message: "third this hour", source: "agent" }));
    calls.__resetCallsForTests();

    requests = [];
    const rows = mk2.listCalls({ limit: 500 }).length;
    const r = await calls.placeCall({ message: "fourth this hour", source: "agent" });
    expect(r).toEqual({ ok: false, reason: "Bland rate limit reached: 3 calls in the last hour (calls.bland.maxPerHour = 3)" });
    expect(requests).toEqual([]);
    expect(mk2.listCalls({ limit: 500 }).length).toBe(rows);
    expect(pushes).toEqual([]);

    await clock.advance(60 * MIN);
    settings.bland.maxPerDay = 4;
    const day = await calls.placeCall({ message: "too many today", source: "agent" });
    expect(day).toEqual({ ok: false, reason: "Bland rate limit reached: 4 calls in the last 24 hours (calls.bland.maxPerDay = 4)" });
    expect(requests).toEqual([]);
  });

  test("low balance: no POST, the PWA rings instead and the owner gets one notice", async () => {
    balance = 0.25;
    const r = await calls.placeCall({ message: "Water leak in the basement", urgency: "high", source: "agent" });
    expect(requests.map((q) => q.method)).toEqual(["GET"]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.call).toMatchObject({ backend: "pwa", status: "ringing" });
    expect(r.note).toContain("Bland balance is $0.25 (minimum $0.30)");
    expect(pushes.length).toBe(1);
    expect(broadcasts.map((b) => b.id)).toEqual([r.call.id]);
    await flush();
    expect(notices).toEqual(["Phone call not placed: Bland balance is $0.25 (minimum $0.30). Rang the Control Center instead. Alert: Water leak in the basement"]);
  });

  test("the default fetch dep refuses the network under test (fallback, never a dial)", async () => {
    calls.__setCallDepsForTests({
      now: () => clock.t,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      sendPush: async () => {},
      subscriptionCount: () => 1,
      isQuietHours: async () => false,
      settings: () => settings,
      broadcast: () => {},
      emitEvent: () => {},
      blandApiKey: () => FAKE_KEY,
      notify: async () => {},
    });
    const r = await calls.placeCall({ message: "x", source: "agent" });
    expect(r.ok && r.call.backend).toBe("pwa");
    expect(r.ok && r.note).toContain("Bland network access is disabled under test");
  });
});

describe("status mapping + polling", () => {
  const NOW = 1_234;
  test("mapBlandCall", () => {
    const done = bland.mapBlandCall(
      {
        completed: true,
        status: "Completed",
        answered_by: "human",
        corrected_duration: "45",
        call_length: 0.9,
        summary: "  Sir acknowledged the alert. ",
        transcripts: [
          { id: 1, created_at: "2026-12-10T10:00:00.000Z", text: "JARVIS here, sir.", user: "assistant" },
          { id: 2, created_at: "bogus", text: "Got it.", user: "user" },
          { id: 3, created_at: "2026-12-10T10:00:05.000Z", text: "transfer", user: "agent-action" },
          { id: 4, created_at: "2026-12-10T10:00:06.000Z", text: "  ", user: "assistant" },
        ],
      },
      NOW,
    );
    expect(done).toEqual({
      status: "completed",
      terminal: true,
      voicemail: false,
      durationSec: 45,
      summary: "Sir acknowledged the alert.",
      transcript: [
        { role: "assistant", text: "JARVIS here, sir.", at: Date.parse("2026-12-10T10:00:00.000Z") },
        { role: "user", text: "Got it.", at: NOW },
      ],
      error: null,
    });

    const vm = bland.mapBlandCall({ completed: true, status: "completed", answered_by: "voicemail", call_length: 0.5, concatenated_transcript: "assistant: This is JARVIS" }, NOW);
    expect(vm).toMatchObject({ status: "no-answer", terminal: true, voicemail: true, durationSec: 30 });
    expect(vm.summary).toBe("Went to voicemail; the alert was left as a message.\n\nTranscript:\nassistant: This is JARVIS");

    expect(bland.mapBlandCall({ status: "no-answer" }, NOW)).toMatchObject({ status: "no-answer", terminal: true, voicemail: false, error: null });
    expect(bland.mapBlandCall({ completed: true, answered_by: "no-answer" }, NOW).status).toBe("no-answer");
    expect(bland.mapBlandCall({ status: "busy" }, NOW)).toMatchObject({ status: "busy", terminal: true });
    expect(bland.mapBlandCall({ status: "failed", error_message: "Invalid number" }, NOW)).toMatchObject({ status: "failed", error: "Invalid number" });
    expect(bland.mapBlandCall({ queue_status: "call_error" }, NOW)).toMatchObject({ status: "failed", terminal: true, error: "call_error" });
    expect(bland.mapBlandCall({ status: "canceled" }, NOW)).toMatchObject({ status: "failed", error: "canceled" });
    expect(bland.mapBlandCall({ queue_status: "queued", completed: false }, NOW)).toMatchObject({ status: "ringing", terminal: false, durationSec: null, summary: null });
    expect(bland.mapBlandCall({ queue_status: "started", answered_by: "human" }, NOW)).toMatchObject({ status: "in-progress", terminal: false });
    expect(bland.mapBlandCall({ status: "in_progress" }, NOW).status).toBe("in-progress");
    expect(bland.mapBlandCall({}, NOW)).toMatchObject({ status: "ringing", terminal: false, transcript: [], summary: null });
  });

  test("ringing → in-progress → completed with transcript, summary and duration; a low balance afterwards is reported once", async () => {
    const call = ok(await calls.placeCall({ message: "Your flight is delayed", urgency: "high", source: "agent" }));
    const placedAt = clock.t;
    await poll(1);
    expect(mk2.getCall(call.id)?.status).toBe("ringing");

    detailsReply = () => json({ queue_status: "started", answered_by: "human", completed: false });
    await poll(1);
    const answered = mk2.getCall(call.id)!;
    expect(answered.status).toBe("in-progress");
    expect(answered.answeredAt).toBe(clock.t);

    balance = 0.8;
    detailsReply = () =>
      json({
        completed: true,
        status: "completed",
        queue_status: "complete",
        answered_by: "human",
        corrected_duration: "42",
        summary: "Sir acknowledged the delay.",
        transcripts: [
          { id: 1, created_at: new Date(placedAt + 10_000).toISOString(), text: "JARVIS here, sir. Your flight is delayed.", user: "assistant" },
          { id: 2, created_at: new Date(placedAt + 14_000).toISOString(), text: "Got it, thanks.", user: "user" },
        ],
      });
    await poll(1);
    const done = mk2.getCall(call.id)!;
    expect(done).toMatchObject({ status: "completed", endedAt: clock.t, durationSec: 42, answeredAt: answered.answeredAt, summary: "Sir acknowledged the delay.", error: null });
    expect(done.transcript.map((t) => [t.role, t.text])).toEqual([
      ["assistant", "JARVIS here, sir. Your flight is delayed."],
      ["user", "Got it, thanks."],
    ]);
    expect(calls.activeCallIds()).toEqual([]);
    expect(clock.pending()).toBe(0);
    expect(broadcasts).toEqual([]);

    await flush();
    expect(requests.at(-1)?.url).toBe(`${bland.BLAND_API_BASE}/me`);
    expect(notices).toEqual(["Bland balance is low: $0.80 left (about 5 min of calls at ~$0.14/min). Top up at app.bland.ai to keep phone alerts working."]);
    expect(repo.getSetting<number>("calls.bland.lowBalanceNotifiedAt", 0)).toBe(clock.t);

    // the agent reads the outcome with get_call
    const getCall = callsConnector.tools(fakeCtx()).find((t) => t.name === "get_call")!;
    const read = await getCall.run(fakeCtx() as never, { callId: call.id });
    expect(read.isError).toBeFalsy();
    expect(read.summary).toBe(`call ${call.id.slice(0, 8)} — completed, 42 s`);
    expect(read.content[0]).toMatchObject({
      type: "json",
      value: {
        callId: call.id,
        backend: "bland",
        status: "completed",
        durationSec: 42,
        summary: "Sir acknowledged the delay.",
        transcript: [
          { role: "assistant", text: "JARVIS here, sir. Your flight is delayed." },
          { role: "user", text: "Got it, thanks." },
        ],
      },
    });
    expect((await getCall.run(fakeCtx() as never, { callId: "no-such-call" })).isError).toBe(true);
  });

  test("a completed call without notes yet waits up to 3 more polls, then finalises anyway", async () => {
    const call = ok(await calls.placeCall({ message: "x", source: "agent" }));
    detailsReply = () => json({ completed: true, status: "completed", answered_by: "human", call_length: 0.25 });
    await poll(3);
    expect(mk2.getCall(call.id)?.status).toBe("ringing");
    await poll(1);
    expect(mk2.getCall(call.id)).toMatchObject({ status: "completed", durationSec: 15, summary: null });
    expect(clock.pending()).toBe(0);
  });

  test("deadline: never terminal → failed after maxMinutes + 2 min, polling stops", async () => {
    const call = ok(await calls.placeCall({ message: "stuck", source: "agent" }));
    await poll((4 * MIN) / bland.BLAND_POLL_INTERVAL_MS - 1);
    expect(mk2.getCall(call.id)?.status).toBe("ringing");
    await poll(1);
    expect(mk2.getCall(call.id)).toMatchObject({ status: "failed", error: "no final status from Bland after 4 min", endedAt: clock.t });
    expect(calls.activeCallIds()).toEqual([]);
    expect(clock.pending()).toBe(0);
  });
});

describe("callForHighUrgency", () => {
  test("places one call, refuses the same alert for 10 minutes, honours onHighUrgency", async () => {
    const first = await calls.callForHighUrgency({ text: "**Server** down\n  at 3pm", source: "pulse" });
    expect(first.ok && first.call).toMatchObject({ backend: "bland", urgency: "high", message: "Server down at 3pm" });
    calls.__resetCallsForTests();

    expect(await calls.callForHighUrgency({ text: "server   DOWN at 3pm" })).toEqual({ ok: false, reason: "duplicate of a call placed in the last 10 minutes" });
    await clock.advance(calls.HIGH_URGENCY_DEDUPE_MS);
    const again = await calls.callForHighUrgency({ text: "server   DOWN at 3pm" });
    expect(again.ok).toBe(true);
    calls.__resetCallsForTests();

    settings.onHighUrgency = false;
    const rows = mk2.listCalls({ limit: 500 }).length;
    const off = await calls.callForHighUrgency({ text: "Something else entirely" });
    expect(off.ok).toBe(false);
    expect(mk2.listCalls({ limit: 500 }).length).toBe(rows);
  });
});

describe("readiness", () => {
  test("explicit bland without the secret needs setup; with it (and calls enabled) it is ready", () => {
    repo.setSetting("calls.backend", "bland");
    repo.setSetting("calls.enabled", true);
    try {
      expect(callsReadiness()).toEqual({ state: "needs_setup", detail: "Bland backend not configured — the bland.apiKey secret is missing.", missing: ["bland.apiKey"] });
      setSecret(bland.BLAND_SECRET_KEY, FAKE_KEY);
      expect(callsReadiness()).toEqual({ state: "ready", detail: "ready — Bland backend; calls +1 860-510-8692 from Bland pool" });
      repo.setSetting("calls.bland.from", "+15550001111");
      expect(callsReadiness().detail).toBe("ready — Bland backend; calls +1 860-510-8692 from +1 555-000-1111");
    } finally {
      setSecret(bland.BLAND_SECRET_KEY, ""); // "" = unset
      for (const k of ["calls.backend", "calls.enabled", "calls.bland.from"]) repo.deleteSetting(k);
    }
  });
});
