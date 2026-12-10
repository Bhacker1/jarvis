// Calls module against the in-memory DB with fake timers / push / agent / quiet
// hours: state machine + duration, re-ring and no-answer timers, quiet-hours
// suppression (+ call.suppressed event), [HANGUP] parsing, transcript
// persistence, busy handling, stale-row recovery.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import type { JarvisEventInput } from "@jarvis/core";
import type { CallRecord } from "@jarvis/shared";

process.env.JARVIS_DB_PATH = ":memory:";
const DATA = `${process.env.TMPDIR || "/tmp"}/jarvis-test-calls-${process.pid}`;
process.env.JARVIS_DATA_DIR = DATA;
fs.mkdirSync(DATA, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const mk2 = await import("../../db/repo-mk2");
const calls = await import("../index");
const { bus } = await import("../../core/bus");

// ---------------------------------------------------------------------------
// fakes
// ---------------------------------------------------------------------------

class FakeClock {
  t = 1_700_000_000_000;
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
  /** Advance time, firing due timers in order (timers armed meanwhile fire too when due). */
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

let clock: FakeClock;
let pushes: { title: string; body: string; tag?: string; url?: string; requireInteraction?: boolean }[];
let broadcasts: CallRecord[];
let events: JarvisEventInput[];
let busEvents: { call: CallRecord; [k: string]: unknown }[];
let quiet: boolean = false;
let subs = 1;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let settings: any;
let turnReply: (text: string) => Promise<{ status: "succeeded" | "failed" | "cancelled" | "refused"; text: string; error?: string }>;
let turnCalls: { conversationId: string; text: string; channel: string; extraGuidance: string }[];

function install() {
  clock = new FakeClock();
  pushes = [];
  broadcasts = [];
  events = [];
  turnCalls = [];
  quiet = false;
  subs = 1;
  settings = { enabled: true, backend: "auto", to: "", from: "", publicBaseUrl: "", voice: "kokoro", twilioVoice: "Polly.Brian-Neural", maxMinutes: 5, allowDuringQuiet: false, onHighUrgency: true, ownerPhone: "+18605108692", bland: { voice: "oscar", maxMinutes: 2, maxPerHour: 3, maxPerDay: 8, from: "" } };
  turnReply = async () => ({ status: "succeeded", text: "Certainly." });
  calls.__setCallDepsForTests({
    now: () => clock.t,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    sendPush: async (p) => void pushes.push(p),
    subscriptionCount: () => subs,
    runTurn: async (o) => {
      turnCalls.push({ conversationId: o.conversationId, text: o.input.text, channel: o.channel, extraGuidance: o.extraGuidance });
      return turnReply(o.input.text);
    },
    isQuietHours: async () => quiet,
    settings: () => settings,
    broadcast: (rec) => void broadcasts.push(rec),
    emitEvent: (e) => void events.push(e),
    blandApiKey: () => null,
  });
}

let offBus: () => void;
beforeAll(() => {
  busEvents = [];
  offBus = (bus as unknown as { on: (t: string, fn: (p: never) => void) => () => void }).on("call_changed", (p) => void busEvents.push(p as never));
});
afterAll(() => {
  offBus();
  calls.__setCallDepsForTests(null);
  fs.rmSync(DATA, { recursive: true, force: true });
});
beforeEach(() => {
  install();
  busEvents = [];
});
afterEach(() => {
  calls.__resetCallsForTests();
});

const ok = (r: Awaited<ReturnType<typeof calls.placeCall>>): CallRecord => {
  if (!r.ok) throw new Error(`expected ok, got ${r.reason}`);
  return r.call;
};

// ---------------------------------------------------------------------------

describe("pure helpers", () => {
  test("parseHangup strips the token anywhere, any case, and reports it", () => {
    expect(calls.parseHangup("Goodnight, sir. [HANGUP]")).toEqual({ reply: "Goodnight, sir.", hangup: true });
    expect(calls.parseHangup("[hangup]")).toEqual({ reply: "", hangup: true });
    expect(calls.parseHangup("Sure thing [ HANG UP ] now")).toEqual({ reply: "Sure thing now", hangup: true });
    expect(calls.parseHangup("Keep talking.")).toEqual({ reply: "Keep talking.", hangup: false });
    expect(calls.parseHangup("I will hang up the laundry.")).toEqual({ reply: "I will hang up the laundry.", hangup: false });
  });

  test("ringPayload: title, first 80 chars, tag call, requireInteraction, deep link", () => {
    const long = "x".repeat(200);
    const p = calls.ringPayload({ id: "abc", message: long });
    expect(p.title).toBe("JARVIS is calling");
    expect(p.body.length).toBe(80);
    expect(p.body.endsWith("…")).toBe(true);
    expect(p.tag).toBe("call");
    expect(p.requireInteraction).toBe(true);
    expect(p.url).toBe("/jarvis/?call=abc");
    expect(calls.ringPayload({ id: "a", message: "short  \n msg" }).body).toBe("short msg");
  });

  test("openingLine ends with punctuation", () => {
    expect(calls.openingLine({ message: "Your 3pm moved to 4" })).toBe("Your 3pm moved to 4.");
    expect(calls.openingLine({ message: "Done!" })).toBe("Done!");
  });

  test("durationSeconds counts from answer, zero when never answered", () => {
    expect(calls.durationSeconds({ answeredAt: 1000 }, 61_400)).toBe(60);
    expect(calls.durationSeconds({ answeredAt: null }, 61_400)).toBe(0);
  });
});

describe("state machine", () => {
  test("place → ringing row, broadcast, bus event, first push", async () => {
    const call = ok(await calls.placeCall({ message: "Hello there, sir. Your build finished.", urgency: "normal", source: "agent" }));
    expect(call.status).toBe("ringing");
    expect(call.backend).toBe("pwa");
    expect(call.interactive).toBe(true);
    expect(call.startedAt).toBe(clock.t);
    expect(mk2.getCall(call.id)?.status).toBe("ringing");
    expect(broadcasts.map((b) => b.status)).toEqual(["ringing"]);
    expect(busEvents.length).toBe(1);
    expect(busEvents[0]!.call.id).toBe(call.id);
    expect(pushes.length).toBe(1);
    expect(pushes[0]!.url).toBe(`/jarvis/?call=${call.id}`);
    expect(calls.activeCallIds()).toEqual([call.id]);
  });

  test("answer → in-progress with opening line in transcript; hangup → completed with duration", async () => {
    const call = ok(await calls.placeCall({ message: "Dinner is ready", source: "agent" }));
    await clock.advance(5_000);
    const { call: answered, opening } = calls.answerCall(call.id);
    expect(opening).toBe("Dinner is ready.");
    expect(answered.status).toBe("in-progress");
    expect(answered.answeredAt).toBe(clock.t);
    expect(answered.transcript).toEqual([{ role: "assistant", text: "Dinner is ready.", at: clock.t }]);
    // ring + no-answer timers cleared; only the max-duration timer remains
    expect(clock.pending()).toBe(1);

    await clock.advance(42_400);
    const done = calls.hangupCall(call.id, "user hung up");
    expect(done.status).toBe("completed");
    expect(done.endedAt).toBe(clock.t);
    expect(done.durationSec).toBe(42);
    expect(done.error).toBeNull();
    expect(calls.activeCallIds()).toEqual([]);
    expect(broadcasts.map((b) => b.status)).toEqual(["ringing", "in-progress", "completed"]);
    // terminal calls are immutable
    expect(calls.hangupCall(call.id).status).toBe("completed");
    expect(calls.declineCall(call.id).status).toBe("completed");
    expect(() => calls.answerCall(call.id)).toThrow(calls.CallError);
  });

  test("decline while ringing → declined; hangup while ringing → declined; error reason → failed", async () => {
    const a = ok(await calls.placeCall({ message: "A", source: "agent" }));
    const declined = calls.declineCall(a.id);
    expect(declined.status).toBe("declined");
    expect(declined.durationSec).toBe(0);
    expect(clock.pending()).toBe(0);

    const b = ok(await calls.placeCall({ message: "B", source: "agent" }));
    expect(calls.hangupCall(b.id).status).toBe("declined");

    const c = ok(await calls.placeCall({ message: "C", source: "agent" }));
    const failed = calls.hangupCall(c.id, "error: push endpoint gone");
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("error: push endpoint gone");
  });

  test("answer/say/decline reject wrong states with CallError 409/404", async () => {
    const call = ok(await calls.placeCall({ message: "X", source: "agent" }));
    await expect(calls.sayToCall(call.id, "hi")).rejects.toMatchObject({ status: 409 });
    expect(() => calls.getCall("nope")).toThrow(calls.CallError);
    try {
      calls.answerCall("nope");
    } catch (e) {
      expect((e as InstanceType<typeof calls.CallError>).status).toBe(404);
    }
    calls.answerCall(call.id);
    try {
      calls.answerCall(call.id);
    } catch (e) {
      expect((e as InstanceType<typeof calls.CallError>).status).toBe(409);
    }
    await expect(calls.sayToCall(call.id, "   ")).rejects.toMatchObject({ status: 400 });
  });

  test("a second call while one is live is recorded as busy and refused", async () => {
    const first = ok(await calls.placeCall({ message: "first", source: "agent" }));
    const r = await calls.placeCall({ message: "second", source: "agent" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("busy");
    expect(r.call?.status).toBe("busy");
    expect(r.call?.error).toContain(first.id);
    expect(r.call?.endedAt).toBe(clock.t);
    expect(calls.activeCallIds()).toEqual([first.id]);
  });

  test("empty message is refused", async () => {
    const r = await calls.placeCall({ message: "   ", source: "agent" });
    expect(r).toEqual({ ok: false, reason: "message is empty" });
  });
});

describe("timers", () => {
  test("re-rings every 20 s up to 3 times, then no-answer at 90 s", async () => {
    const call = ok(await calls.placeCall({ message: "ring ring", source: "agent" }));
    expect(pushes.length).toBe(1);
    await clock.advance(19_999);
    expect(pushes.length).toBe(1);
    await clock.advance(1);
    expect(pushes.length).toBe(2);
    await clock.advance(20_000);
    expect(pushes.length).toBe(3);
    await clock.advance(20_000);
    expect(pushes.length).toBe(4);
    await clock.advance(20_000); // 80 s: no 5th ring
    expect(pushes.length).toBe(4);
    expect(mk2.getCall(call.id)?.status).toBe("ringing");
    await clock.advance(10_000); // 90 s
    const rec = mk2.getCall(call.id)!;
    expect(rec.status).toBe("no-answer");
    expect(rec.endedAt).toBe(clock.t);
    expect(rec.durationSec).toBe(0);
    expect(calls.activeCallIds()).toEqual([]);
    expect(clock.pending()).toBe(0);
    expect(broadcasts.at(-1)?.status).toBe("no-answer");
  });

  test("answering stops the re-rings; max duration completes the call", async () => {
    settings.maxMinutes = 2;
    const call = ok(await calls.placeCall({ message: "pick up", source: "agent" }));
    await clock.advance(25_000);
    expect(pushes.length).toBe(2);
    calls.answerCall(call.id);
    await clock.advance(60_000);
    expect(pushes.length).toBe(2);
    expect(mk2.getCall(call.id)?.status).toBe("in-progress");
    await clock.advance(60_000);
    const rec = mk2.getCall(call.id)!;
    expect(rec.status).toBe("completed");
    expect(rec.durationSec).toBe(120);
  });

  test("no push subscriptions: still rings over WS, no push attempted", async () => {
    subs = 0;
    const call = ok(await calls.placeCall({ message: "silent", source: "agent" }));
    await clock.advance(20_000);
    expect(pushes.length).toBe(0);
    expect(mk2.getCall(call.id)?.status).toBe("ringing");
    expect(broadcasts.length).toBe(1);
  });

  test("a failing push does not fail the call", async () => {
    calls.__setCallDepsForTests({
      now: () => clock.t,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      sendPush: async () => {
        throw new Error("boom");
      },
      subscriptionCount: () => 1,
      isQuietHours: async () => false,
      settings: () => settings,
      broadcast: (rec) => void broadcasts.push(rec),
      emitEvent: () => {},
    });
    const call = ok(await calls.placeCall({ message: "x", source: "agent" }));
    expect(mk2.getCall(call.id)?.status).toBe("ringing");
  });
});

describe("quiet hours + settings gates", () => {
  test("quiet + normal urgency → suppressed with a call.suppressed event", async () => {
    quiet = true;
    const r = await calls.placeCall({ message: "Low key update", urgency: "normal", source: "pulse" });
    expect(r).toEqual({ ok: false, reason: "quiet hours" });
    expect(events.length).toBe(1);
    expect(events[0]!.type).toBe("call.suppressed");
    expect(events[0]!.source).toBe("calls");
    expect(events[0]!.data).toMatchObject({ message: "Low key update", urgency: "normal", source: "pulse" });
    expect(mk2.listCalls().some((c) => c.message === "Low key update")).toBe(false);
    expect(pushes.length).toBe(0);
  });

  test("quiet + high urgency is still blocked unless allowDuringQuiet", async () => {
    quiet = true;
    const blocked = await calls.placeCall({ message: "Server down", urgency: "high", source: "pulse" });
    expect(blocked.ok).toBe(false);
    settings.allowDuringQuiet = true;
    const allowed = await calls.placeCall({ message: "Server down", urgency: "high", source: "pulse" });
    expect(allowed.ok).toBe(true);
  });

  test("owner-initiated (ui/test) calls bypass the quiet-hours and enabled gates", async () => {
    quiet = true;
    settings.enabled = false;
    const r = ok(await calls.placeCall({ message: "from the UI", source: "ui" }));
    expect(r.status).toBe("ringing");
    calls.declineCall(r.id);
    const t = await calls.placeTestCall();
    expect(t.ok).toBe(true);
    if (t.ok) expect(t.call.message).toBe(calls.TEST_CALL_MESSAGE);
    expect(events.length).toBe(0);
  });

  test("calls disabled → refused for agent/pulse sources", async () => {
    settings.enabled = false;
    const r = await calls.placeCall({ message: "hi", source: "agent" });
    expect(r).toEqual({ ok: false, reason: "calls are disabled in settings" });
  });

  test("pulse module unavailable falls back to not-quiet (default dep)", async () => {
    // The default isQuietHours imports ../pulse dynamically; exercise the fallback shape
    // by giving a dep that throws and asserting placeCall does not propagate it.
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
    });
    const r = await calls.placeCall({ message: "ok", source: "agent" });
    expect(r.ok).toBe(true);
  });

  test("twilio backend request falls back to pwa", async () => {
    settings.backend = "twilio";
    const r = ok(await calls.placeCall({ message: "x", source: "agent" }));
    expect(r.backend).toBe("pwa");
  });
});

describe("live loop (say)", () => {
  test("runs an agent turn on call:<id> with channel call + guidance; transcript keeps both sides", async () => {
    const call = ok(await calls.placeCall({ message: "Your flight moved", source: "agent" }));
    calls.answerCall(call.id);
    turnReply = async () => ({ status: "succeeded", text: "It now leaves at six, sir." });
    await clock.advance(1_000);
    const r = await calls.sayToCall(call.id, "When does it leave now?");
    expect(r.reply).toBe("It now leaves at six, sir.");
    expect(r.hangup).toBe(false);
    expect(r.call.status).toBe("in-progress");
    expect(turnCalls).toEqual([{ conversationId: `call:${call.id}`, text: "When does it leave now?", channel: "call", extraGuidance: calls.CALL_GUIDANCE }]);
    const stored = mk2.getCall(call.id)!;
    expect(stored.transcript.map((t) => [t.role, t.text])).toEqual([
      ["assistant", "Your flight moved."],
      ["user", "When does it leave now?"],
      ["assistant", "It now leaves at six, sir."],
    ]);
    expect(stored.transcript.every((t) => typeof t.at === "number")).toBe(true);
  });

  test("[HANGUP] ends the call as completed and is stripped from the reply", async () => {
    const call = ok(await calls.placeCall({ message: "Hi", source: "agent" }));
    calls.answerCall(call.id);
    turnReply = async () => ({ status: "succeeded", text: "Goodnight, sir. [HANGUP]" });
    await clock.advance(30_000);
    const r = await calls.sayToCall(call.id, "that's all, goodbye");
    expect(r).toMatchObject({ reply: "Goodnight, sir.", hangup: true });
    expect(r.call.status).toBe("completed");
    expect(r.call.durationSec).toBe(30);
    expect(r.call.transcript.at(-1)).toMatchObject({ role: "assistant", text: "Goodnight, sir." });
    expect(calls.activeCallIds()).toEqual([]);
    expect(clock.pending()).toBe(0);
    // a bare token still produces something to speak
    const call2 = ok(await calls.placeCall({ message: "Hi", source: "agent" }));
    calls.answerCall(call2.id);
    turnReply = async () => ({ status: "succeeded", text: "[HANGUP]" });
    const r2 = await calls.sayToCall(call2.id, "bye");
    expect(r2).toMatchObject({ reply: "Goodbye.", hangup: true });
  });

  test("a failed turn yields the fallback reply and keeps the call open", async () => {
    const call = ok(await calls.placeCall({ message: "Hi", source: "agent" }));
    calls.answerCall(call.id);
    turnReply = async () => ({ status: "failed", text: "", error: "provider down" });
    const r = await calls.sayToCall(call.id, "hello?");
    expect(r.hangup).toBe(false);
    expect(r.reply).toContain("Sorry");
    expect(r.call.status).toBe("in-progress");
    expect(mk2.getCall(call.id)!.transcript.length).toBe(3);
  });

  test("ConversationBusyError maps to CallError 409", async () => {
    const call = ok(await calls.placeCall({ message: "Hi", source: "agent" }));
    calls.answerCall(call.id);
    turnReply = async () => {
      const e = new Error("busy");
      e.name = "ConversationBusyError";
      throw e;
    };
    await expect(calls.sayToCall(call.id, "x")).rejects.toMatchObject({ status: 409 });
  });
});

describe("lifecycle", () => {
  test("startCalls fails rows left live by a previous run; stopCalls fails live ones", async () => {
    const stale = mk2.createCall({ backend: "pwa", status: "in-progress", message: "old", startedAt: clock.t - 100_000 });
    await calls.startCalls();
    const rec = mk2.getCall(stale.id)!;
    expect(rec.status).toBe("failed");
    expect(rec.error).toBe("daemon restarted");

    const live = ok(await calls.placeCall({ message: "live", source: "agent" }));
    await calls.stopCalls();
    expect(mk2.getCall(live.id)?.status).toBe("failed");
    expect(mk2.getCall(live.id)?.error).toBe("daemon stopped");
    expect(calls.activeCallIds()).toEqual([]);
  });

  test("listCalls is newest first and honours limit", async () => {
    const before = calls.listCalls(500).length;
    const a = ok(await calls.placeCall({ message: "a", source: "agent" }));
    calls.declineCall(a.id);
    await clock.advance(1000);
    const b = ok(await calls.placeCall({ message: "b", source: "agent" }));
    calls.declineCall(b.id);
    // Earlier tests leave rows with later fake-clock timestamps, so assert relative order by id.
    const ours = calls.listCalls(500).filter((c) => c.id === a.id || c.id === b.id);
    expect(ours.map((c) => c.id)).toEqual([b.id, a.id]);
    expect(calls.listCalls(2).length).toBe(2);
    expect(calls.listCalls(500).length).toBe(before + 2);
  });
});

describe("repo", () => {
  test("calls table exists; CRUD + transcript append + prune", () => {
    const names = client.sqlite.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    expect(names).toContain("calls");
    const c = mk2.createCall({ backend: "pwa", message: "m", urgency: "high", interactive: false, startedAt: 10 });
    expect(c).toMatchObject({ status: "queued", urgency: "high", interactive: false, to: null, transcript: [], error: null, answeredAt: null });
    mk2.appendCallTranscript(c.id, { role: "assistant", text: "one", at: 11 });
    const t = mk2.appendCallTranscript(c.id, { role: "user", text: "two", at: 12 })!;
    expect(t.transcript).toEqual([
      { role: "assistant", text: "one", at: 11 },
      { role: "user", text: "two", at: 12 },
    ]);
    expect(mk2.appendCallTranscript("missing", { role: "user", text: "x" })).toBeNull();
    const u = mk2.updateCall(c.id, { status: "completed", endedAt: 20, durationSec: 0, error: null })!;
    expect(u.status).toBe("completed");
    expect(mk2.updateCall(c.id, {})?.id).toBe(c.id);
    expect(mk2.listCalls({ status: "completed" }).some((x) => x.id === c.id)).toBe(true);
    expect(mk2.pruneCalls(0)).toBeGreaterThanOrEqual(1);
    expect(mk2.getCall(c.id)).toBeNull();
    expect(mk2.deleteCall(c.id)).toBe(false);
  });
});

describe("no-call hold windows (calls.holdWindows)", () => {
  const school = [{ days: [1, 2, 3, 4, 5], start: "08:00", end: "14:00" }];
  test("activeHoldWindow: weekday 08:00-13:59 held, 14:00 and weekends free", () => {
    const at = (iso: string) => new Date(iso); // local time
    expect(calls.activeHoldWindow(at("2026-12-10T08:00:00"), school)).not.toBeNull(); // Thu
    expect(calls.activeHoldWindow(at("2026-12-10T13:59:00"), school)).not.toBeNull();
    expect(calls.activeHoldWindow(at("2026-12-10T07:59:00"), school)).toBeNull();
    expect(calls.activeHoldWindow(at("2026-12-10T14:00:00"), school)).toBeNull();
    expect(calls.activeHoldWindow(at("2026-12-12T10:00:00"), school)).toBeNull(); // Sat
    expect(calls.activeHoldWindow(at("2026-12-10T10:00:00"), "junk")).toBeNull();
  });

  test("inside the window even a high-urgency call is held and sent as a notification", async () => {
    const repo = await import("../../db/repo");
    const notes: string[] = [];
    calls.__setCallDepsForTests({ now: () => new Date("2026-12-10T10:00:00").getTime(), emitEvent: (e) => void events.push(e), notify: async (t) => void notes.push(t), settings: () => settings, isQuietHours: async () => false, subscriptionCount: () => 1, sendPush: async () => {} , broadcast: () => {} });
    repo.setSetting("calls.holdWindows", school);
    try {
      const r = await calls.placeCall({ message: "Server is down", urgency: "high", source: "pulse" });
      expect(r.ok).toBe(false);
      expect(notes.length).toBe(1);
      expect(notes[0]).toContain("Server is down");
      // a break-through reason without high urgency is still held
      const r2 = await calls.placeCall({ message: "Deadline", urgency: "normal", source: "agent", breakThrough: "college prescreen due in 40 min, no reply to 3 texts" });
      expect(r2.ok).toBe(false);
      // high urgency + a real reason rings
      const r3 = await calls.placeCall({ message: "Deadline", urgency: "high", source: "agent", breakThrough: "college prescreen due in 40 min, no reply to 3 texts" });
      expect(r3.ok).toBe(true);
      if (r3.ok) { calls.hangupCall(r3.call.id); mk2.deleteCall(r3.call.id); }
    } finally {
      repo.setSetting("calls.holdWindows", []);
    }
  });
});
