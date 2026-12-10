// Pulse turn end to end against an in-memory DB with a fake agent turn.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import { DEFAULT_PULSE_MODEL, findModel } from "@jarvis/shared";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = `${process.env.TMPDIR || "/tmp"}/jarvis-test-pulse-${process.pid}`;
fs.mkdirSync(process.env.JARVIS_DATA_DIR, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const repo = await import("../../db/repo");
const mk2 = await import("../../db/repo-mk2");
const host = await import("../../core/host");
const engine = await import("../engine");
const { pulseConnector } = await import("../connector");
const { bus } = await import("../../core/bus");

type Sent = { channelId: string; text: string; urgency: string };
const sent: Sent[] = [];
engine.setChannelSenderForTests(async (channelId, _target, msg) => {
  if (channelId === "broken") throw new Error("channel down");
  sent.push({ channelId, text: msg.text, urgency: msg.urgency });
});
// calls.onHighUrgency: never reach the real calls module from these tests.
const rung: { text: string; source?: string }[] = [];
const recordingCaller = async (input: { text: string; source?: string }) => {
  rung.push(input);
  return { ok: false as const, reason: "calls disabled" };
};
engine.setHighUrgencyCallerForTests(recordingCaller);

function tool(name: string) {
  const t = pulseConnector.tools(host.makeConnectorContext("pulse")).find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

beforeAll(() => {
  repo.setSetting("pulse.channels", ["web", "push"]);
  repo.setSetting("pulse.quietStart", "23:00");
  repo.setSetting("pulse.quietEnd", "23:00"); // disabled by default in tests
  repo.setSetting("pulse.quietUntil", null);
  repo.setSetting("timezone", "UTC");
  repo.setSetting("agent.model", "test-model");
  repo.setSetting("agent.fastModel", "test-fast-model");
});

afterAll(() => {
  engine.setRunTurnForTests(null);
  engine.setChannelSenderForTests(null);
  engine.setHighUrgencyCallerForTests(null);
  fs.rmSync(process.env.JARVIS_DATA_DIR!, { recursive: true, force: true });
});

describe("pulse connector shape", () => {
  test("id/category/tools + hidden stay_quiet", () => {
    expect(pulseConnector.id).toBe("pulse");
    expect(pulseConnector.category).toBe("meta");
    const names = pulseConnector.tools(host.makeConnectorContext("pulse")).map((t) => t.name);
    expect(names).toEqual(["notify", "stay_quiet", "schedule_followup", "list_pulses", "trigger_heartbeat"]);
    expect(tool("stay_quiet").hidden).toBe(true);
    expect(tool("notify").risk).toBe("write");
  });
  test("toolFilter admits read tools, pulse tools and the three allowed writes", () => {
    const f = engine.pulseToolFilter;
    const mk = (name: string, risk: any, connectorId?: string) => ({ name, risk, connectorId }) as any;
    expect(f(mk("read_file", "read", "filesystem"))).toBe(true);
    expect(f(mk("notify", "write", "pulse"))).toBe(true);
    expect(f(mk("create_task", "write", "tasks"))).toBe(true);
    expect(f(mk("remember", "write", "memory"))).toBe(true);
    expect(f(mk("run_protocol", "write", "protocols"))).toBe(true);
    expect(f(mk("send_imessage", "send", "messages"))).toBe(false);
    expect(f(mk("write_file", "write", "filesystem"))).toBe(false);
  });
});

describe("runPulseTurn", () => {
  test("no events and not a heartbeat → no pulse", async () => {
    engine.setRunTurnForTests(async () => {
      throw new Error("should not be called");
    });
    expect(await engine.runPulseTurn({ reason: "events" })).toBeNull();
  });

  test("pulse model defaults to a Sonnet-class model (not the agent or fast model); an explicit pulse.model wins", () => {
    expect(engine.pulseSettings().model).toBe(DEFAULT_PULSE_MODEL);
    expect(findModel(DEFAULT_PULSE_MODEL)?.tier).toBe("balanced");
    repo.setSetting("pulse.model", "explicit-pulse-model");
    expect(engine.pulseSettings().model).toBe("explicit-pulse-model");
    repo.setSetting("pulse.model", null);
    expect(engine.pulseSettings().model).toBe(DEFAULT_PULSE_MODEL);
  });

  test("notify path: events handled, pulse row written, WS/bus notified", async () => {
    sent.length = 0;
    const e1 = host.emitEvent({ type: "gmail.new", title: "Invoice from Acme", source: "gmail", urgency: "normal", data: { from: "acme" } })!;
    const e2 = host.emitEvent({ type: "calendar.upcoming", title: "Standup in 20 min", source: "gcal" })!;
    expect(e1).not.toBeNull();
    expect(mk2.countUnhandledEvents()).toBe(2);

    let seen: any = null;
    engine.setRunTurnForTests(async (req) => {
      seen = req;
      expect(req.channel).toBe("pulse");
      expect(req.actor.kind).toBe("pulse");
      expect(req.maxIterations).toBe(8);
      expect(req.model).toBe(DEFAULT_PULSE_MODEL); // pulse.model unset → Sonnet-class default
      expect(req.freshSession).toBe(true); // no carry-over of earlier pulse turns
      expect(req.alwaysLoad).toEqual(expect.arrayContaining(["stay_quiet", "notify"]));
      expect(req.contextExtra).toContain("gmail.new — Invoice from Acme");
      expect(req.extraGuidance).toContain("PULSE TURN");
      const ctx = host.makeToolContext(req.actor, "pulse");
      const res = await tool("notify").run(ctx, { text: "Acme sent an invoice; standup in 20 minutes.", urgency: "normal" });
      expect(res.isError).toBeFalsy();
      return { status: "succeeded", text: "", toolCalls: [{ toolName: "notify", isError: false }] };
    });

    const decided: any[] = [];
    const off = bus.on("pulse_decided", (p) => void decided.push(p));
    const pulse = await engine.runPulseTurn({ reason: "events" });
    off();

    expect(seen.conversationId).toBe("pulse");
    expect(pulse).not.toBeNull();
    expect(pulse!.decision).toBe("notify");
    expect(pulse!.text).toBe("Acme sent an invoice; standup in 20 minutes.");
    expect(pulse!.channel!.split(",").sort()).toEqual(["push", "web"]);
    expect(pulse!.model).toBe(DEFAULT_PULSE_MODEL);
    expect(pulse!.events.map((e) => e.id).sort()).toEqual([e1.id, e2.id].sort());
    expect(mk2.countUnhandledEvents()).toBe(0);
    expect(mk2.getEvent(e1.id)!.handledAt).not.toBeNull();
    expect(mk2.getPulse(pulse!.id)!.decision).toBe("notify");
    expect(mk2.lastNotifyingPulse()!.id).toBe(pulse!.id);
    expect(sent.map((s) => s.channelId).sort()).toEqual(["push", "web"]);
    expect(decided.length).toBe(1);
    expect(decided[0].pulseId).toBe(pulse!.id);
    expect(decided[0].decision).toBe("notify");
    // the fingerprint is now in the 24h "already notified" list the next turn sees
    expect(engine.recentlyNotifiedFingerprints()).toContain("gmail.new:Invoice from Acme");
  });

  test("stay_quiet path records the reason; acted tools are derived from toolCalls", async () => {
    host.emitEvent({ type: "rss.new", title: "Some blog post", source: "rss", urgency: "low" });
    engine.setRunTurnForTests(async (req) => {
      const ctx = host.makeToolContext(req.actor, "pulse");
      await tool("stay_quiet").run(ctx, { reason: "A low-priority blog post; nothing actionable." });
      return { status: "succeeded", text: "prose", toolCalls: [{ toolName: "create_task", isError: false }, { toolName: "stay_quiet", isError: false }] };
    });
    const pulse = await engine.runPulseTurn({ reason: "events" });
    expect(pulse!.decision).toBe("acted:create_task");
    expect(pulse!.text).toBe("A low-priority blog post; nothing actionable.");
    expect(pulse!.channel).toBeNull();

    // the agent reports tool runs on the internal bus (audit sink) → "acted" without toolCalls in the result
    host.emitEvent({ type: "rss.new", title: "Via bus", source: "rss", urgency: "low" });
    engine.setRunTurnForTests(async (req) => {
      const rec = (toolName: string, isError = false) => ({ id: "tc", toolName, actor: req.actor, input: {}, outputSummary: "", isError, decision: "auto", startedAt: 0, durationMs: 1 }) as any;
      bus.emit("tool_called", { record: rec("remember") });
      bus.emit("tool_called", { record: rec("run_protocol", true) }); // failed → not counted
      bus.emit("tool_called", { record: rec("read_file") }); // read → not counted
      bus.emit("tool_called", { record: { ...rec("create_task"), actor: { kind: "user", via: "web" } } }); // other actor → ignored
      const ctx = host.makeToolContext(req.actor, "pulse");
      await tool("stay_quiet").run(ctx, { reason: "Remembered it." });
      return { status: "succeeded", text: "" };
    });
    const viaBus = await engine.runPulseTurn({ reason: "events" });
    expect(viaBus!.decision).toBe("acted:remember");

    host.emitEvent({ type: "rss.new", title: "Another post", source: "rss", urgency: "low" });
    engine.setRunTurnForTests(async (req) => {
      const ctx = host.makeToolContext(req.actor, "pulse");
      await tool("stay_quiet").run(ctx, { reason: "Nothing new." });
      return { status: "succeeded", text: "", toolCalls: [] };
    });
    const p2 = await engine.runPulseTurn({ reason: "events" });
    expect(p2!.decision).toBe("stay_quiet");
  });

  test("a failing turn is recorded as error and still marks events handled", async () => {
    const e = host.emitEvent({ type: "job.finished", title: "Build done", source: "claude_code" })!;
    engine.setRunTurnForTests(async () => {
      throw new Error("provider exploded");
    });
    const pulse = await engine.runPulseTurn({ reason: "events" });
    expect(pulse!.decision).toBe("error");
    expect(pulse!.text).toBe("provider exploded");
    expect(mk2.getEvent(e.id)!.handledAt).not.toBeNull();
  });

  test("briefing.due is delivered directly when the agent is unavailable", async () => {
    sent.length = 0;
    host.emitEvent({ type: "briefing.due", title: "Daily briefing", source: "briefing", data: { summary: "Good morning. You have 2 open tasks." } });
    engine.setRunTurnForTests(async () => ({ status: "failed", error: "no provider" }));
    const pulse = await engine.runPulseTurn({ reason: "events" });
    expect(pulse!.decision).toBe("notify");
    expect(pulse!.text).toBe("Good morning. You have 2 open tasks.");
    expect(sent.some((s) => s.text.includes("Good morning"))).toBe(true);
  });

  test("turns are serialised", async () => {
    host.emitEvent({ type: "a.b", title: "one", source: "t" });
    let concurrent = 0;
    let max = 0;
    engine.setRunTurnForTests(async (req) => {
      concurrent++;
      max = Math.max(max, concurrent);
      await new Promise((r) => setTimeout(r, 20));
      concurrent--;
      const ctx = host.makeToolContext(req.actor, "pulse");
      await tool("stay_quiet").run(ctx, { reason: "serial" });
      return { status: "succeeded" };
    });
    const [p1, p2] = await Promise.all([engine.runPulseTurn({ heartbeat: true, reason: "x" }), engine.runPulseTurn({ heartbeat: true, reason: "y" })]);
    expect(max).toBe(1);
    expect(p1).not.toBeNull();
    expect(p2).not.toBeNull();
  });
});

describe("deliverNotification + quiet hours", () => {
  test("delivers to configured channels, honours an explicit channel, reports failures", async () => {
    sent.length = 0;
    const r = await engine.deliverNotification({ text: "hello", urgency: "normal", source: "test" });
    expect(r.suppressed).toBe(false);
    expect(r.delivered.sort()).toEqual(["push", "web"]);
    const one = await engine.deliverNotification({ text: "hi", channel: "web", source: "test" });
    expect(one.delivered).toEqual(["web"]);
    const bad = await engine.deliverNotification({ text: "hi", channel: "broken", source: "test" });
    expect(bad.delivered).toEqual([]);
    expect(bad.failed.broken).toBe("channel down");
    const empty = await engine.deliverNotification({ text: "   ", source: "test" });
    expect(empty.delivered).toEqual([]);
  });

  test("snooze suppresses normal/low but not high, and notify records quiet_hours", async () => {
    sent.length = 0;
    engine.snooze(30);
    expect(engine.isQuietHours()).toBe(true);
    const held = await engine.deliverNotification({ text: "can wait", urgency: "normal", source: "test" });
    expect(held.suppressed).toBe(true);
    expect(held.delivered).toEqual([]);
    const urgent = await engine.deliverNotification({ text: "battery 5%", urgency: "high", source: "test" });
    expect(urgent.suppressed).toBe(false);
    expect(urgent.delivered.length).toBe(2);
    expect(sent.map((s) => s.text)).toEqual(["battery 5%", "battery 5%"]);

    host.emitEvent({ type: "x.quiet", title: "during snooze", source: "t" });
    engine.setRunTurnForTests(async (req) => {
      const ctx = host.makeToolContext(req.actor, "pulse");
      const res = await tool("notify").run(ctx, { text: "not urgent", urgency: "low" });
      expect(res.isError).toBeFalsy();
      expect((res.content[0] as any).text).toContain("held in the Pulse feed");
      return { status: "succeeded" };
    });
    const pulse = await engine.runPulseTurn({ reason: "events" });
    expect(pulse!.decision).toBe("quiet_hours");
    expect(pulse!.text).toBe("not urgent");
    expect(pulse!.channel).toBeNull();

    engine.snooze(0);
    expect(engine.isQuietHours()).toBe(false);
  });

  test("the quiet window from settings is enforced", async () => {
    repo.setSetting("pulse.quietStart", "00:00");
    repo.setSetting("pulse.quietEnd", "23:59");
    const s = engine.getQuietStatus();
    expect(s.quiet).toBe(true);
    expect(s.reason).toBe("window");
    repo.setSetting("pulse.quietEnd", "00:00");
    expect(engine.isQuietHours()).toBe(false);
  });
});

describe("calls.onHighUrgency hook", () => {
  afterEach(() => {
    engine.setHighUrgencyCallerForTests(recordingCaller);
  });

  test("high urgency rings once with the text and source; text channels still deliver", async () => {
    sent.length = 0;
    rung.length = 0;
    engine.setHighUrgencyCallerForTests(async (input) => {
      rung.push(input);
      return { ok: true, call: { id: "c1", backend: "bland" } };
    });
    const r = await engine.deliverNotification({ text: "server down", urgency: "high", source: "pulse" });
    expect(rung).toEqual([{ text: "server down", source: "pulse" }]);
    expect(r.delivered.sort()).toEqual(["push", "web"]);
    expect(sent.map((s) => s.text)).toEqual(["server down", "server down"]);
    expect(r.call).toEqual({ placed: true, callId: "c1", backend: "bland" });

    // notify tells the agent a call is under way, even when no text channel took the message.
    const ctx = host.makeToolContext(host.userActor("web"), "web");
    const ok = await tool("notify").run(ctx, { text: "disk full", urgency: "high" });
    expect((ok.content[0] as any).text).toEndWith(". Also calling the user's phone (bland).");
    const none = await tool("notify").run(ctx, { text: "disk full", urgency: "high", channel: "broken" });
    expect(none.isError).toBeFalsy();
    expect((none.content[0] as any).text).toContain("the user is being called");

    engine.setHighUrgencyCallerForTests(recordingCaller);
    const declined = await engine.deliverNotification({ text: "server down", urgency: "high", source: "pulse" });
    expect(declined.call).toEqual({ placed: false, reason: "calls disabled" });
  });

  test("normal urgency does not ring", async () => {
    rung.length = 0;
    const r = await engine.deliverNotification({ text: "fyi", urgency: "normal", source: "test" });
    expect(rung).toEqual([]);
    expect(r.call).toBeUndefined();
  });

  test("high with the call channel among the targets does not ring twice", async () => {
    rung.length = 0;
    const one = await engine.deliverNotification({ text: "urgent", urgency: "high", channel: "call", source: "test" });
    expect(one.delivered).toEqual(["call"]);
    repo.setSetting("pulse.channels", ["web", "call"]);
    const both = await engine.deliverNotification({ text: "urgent", urgency: "high", source: "test" });
    repo.setSetting("pulse.channels", ["web", "push"]);
    expect(both.delivered.sort()).toEqual(["call", "web"]);
    expect(rung).toEqual([]);
    expect(one.call).toBeUndefined();
  });

  test("a throwing caller does not break delivery", async () => {
    sent.length = 0;
    engine.setHighUrgencyCallerForTests(async () => {
      throw new Error("calls exploded");
    });
    const r = await engine.deliverNotification({ text: "fire", urgency: "high", source: "test" });
    expect(r.delivered.sort()).toEqual(["push", "web"]);
    expect(sent.length).toBe(2);
    expect(r.call).toEqual({ placed: false, reason: "calls exploded" });
  });
});

describe("heartbeat + notify outside a pulse", () => {
  test("runHeartbeat emits a heartbeat event (hour-bucket fingerprint) and runs a turn", async () => {
    let firstCall = true;
    engine.setRunTurnForTests(async (req) => {
      if (firstCall) {
        firstCall = false;
        expect(req.contextExtra).toContain("pulse.heartbeat — Heartbeat");
        expect(req.extraGuidance).toContain("only a heartbeat");
      }
      const ctx = host.makeToolContext(req.actor, "pulse");
      await tool("stay_quiet").run(ctx, { reason: "Heartbeat only." });
      return { status: "succeeded" };
    });
    const res = await engine.runHeartbeat("heartbeat");
    expect(res).not.toBeNull();
    const pulse = mk2.getPulse(res!.pulseId)!;
    expect(pulse.decision).toBe("stay_quiet");
    const hb = pulse.events.find((e) => e.type === "pulse.heartbeat")!;
    expect(hb.fingerprint).toMatch(/^heartbeat-\d{4}-\d{2}-\d{2}T\d{2}$/);
    // a second scheduled heartbeat in the same hour is deduped and nothing else is pending → no model turn
    let turns = 0;
    engine.setRunTurnForTests(async (req) => {
      turns += 1;
      const ctx = host.makeToolContext(req.actor, "pulse");
      await tool("stay_quiet").run(ctx, { reason: "Heartbeat only." });
      return { status: "succeeded" };
    });
    const pulsesBefore = mk2.listPulses(500).length;
    expect(mk2.countUnhandledEvents()).toBe(0);
    const res2 = await engine.runHeartbeat("heartbeat");
    expect(res2).toBeNull();
    expect(turns).toBe(0);
    expect(mk2.listPulses(500).length).toBe(pulsesBefore);
    // …but a deduped heartbeat with other unhandled events still runs the turn
    host.emitEvent({ type: "gmail.new", title: "Late mail", source: "gmail" });
    const res2b = await engine.runHeartbeat("heartbeat");
    expect(res2b).not.toBeNull();
    expect(turns).toBe(1);
    expect(mk2.getPulse(res2b!.pulseId)!.events.map((e) => e.type)).toEqual(["gmail.new"]);
    // manual triggers always carry a fresh fingerprint
    const res3 = await engine.runHeartbeat("manual");
    const hb3 = mk2.getPulse(res3!.pulseId)!.events.find((e) => e.type === "pulse.heartbeat")!;
    expect(hb3.fingerprint!.startsWith("heartbeat-manual-")).toBe(true);
  });

  test("notify from a non-pulse actor still records a feed entry", async () => {
    sent.length = 0;
    const before = mk2.listPulses(100).length;
    const res = await tool("notify").run(host.makeToolContext(host.userActor("web"), "web"), { text: "Ping from the UI", urgency: "normal" });
    expect(res.isError).toBeFalsy();
    const after = mk2.listPulses(100);
    expect(after.length).toBe(before + 1);
    expect(after[0]!.decision).toBe("notify");
    expect(after[0]!.text).toBe("Ping from the UI");
    expect(after[0]!.events).toEqual([]);
  });

  test("schedule_followup persists and emits pulse.followup when due", async () => {
    const f = engine.scheduleFollowup(0.1 / 60, "check the reply", null); // ~0.1s
    expect(engine.listFollowups().some((x) => x.id === f.id)).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(engine.listFollowups().some((x) => x.id === f.id)).toBe(false);
    const ev = mk2.listEvents({ type: "pulse.followup", limit: 1 })[0];
    expect(ev).toBeDefined();
    expect(ev!.title).toBe("check the reply");
    expect(ev!.fingerprint).toBe(`followup-${f.id}`);
  });

  test("getPulseSources lists the engine's own sources", () => {
    const ids = engine.getPulseSources().map((s) => s.id);
    expect(ids).toContain("pulse:heartbeat");
    expect(ids).toContain("pulse:briefing");
    expect(engine.getPulseSources().every((s) => typeof s.running === "boolean")).toBe(true);
  });
});

describe("start/stop lifecycle", () => {
  test("startPulse wires the event listener; events schedule a debounced turn; stopPulse unwires", async () => {
    repo.setSetting("pulse.debounceSec", 0);
    await engine.startPulse();
    expect(engine.isRunning()).toBe(true);
    expect(pulseConnector.status(host.makeConnectorContext("pulse"))).toMatchObject({ state: "ready" });
    let ran = 0;
    engine.setRunTurnForTests(async (req) => {
      ran++;
      const ctx = host.makeToolContext(req.actor, "pulse");
      await tool("stay_quiet").run(ctx, { reason: "ok" });
      return { status: "succeeded" };
    });
    const seen: any[] = [];
    const off = bus.on("event_emitted", (p) => void seen.push(p.event));
    host.emitEvent({ type: "live.event", title: "arrives while running", source: "t", urgency: "high" });
    expect(seen.length).toBe(1);
    expect(engine.engineStats().pendingTurn).toBe(true);
    await new Promise((r) => setTimeout(r, 150));
    expect(ran).toBe(1);
    expect(mk2.countUnhandledEvents()).toBe(0);
    off();
    await engine.stopPulse();
    expect(engine.isRunning()).toBe(false);
    host.emitEvent({ type: "after.stop", title: "ignored by the engine", source: "t" });
    await new Promise((r) => setTimeout(r, 50));
    expect(ran).toBe(1);
    expect(mk2.countUnhandledEvents()).toBe(1);
  });
});

describe("scheduled heartbeats stand down when a turn would be wasted", () => {
  test("quiet hours with nothing waiting: no turn; a manual trigger and a waiting event still run", async () => {
    let turns = 0;
    engine.setRunTurnForTests(async (req) => {
      turns += 1;
      await tool("stay_quiet").run(host.makeToolContext(req.actor, "pulse"), { reason: "Nothing." });
      return { status: "succeeded" };
    });
    client.sqlite.exec("UPDATE events SET handled_at = 1 WHERE handled_at IS NULL");
    repo.setSetting("pulse.quietStart", "00:00");
    repo.setSetting("pulse.quietEnd", "23:59");
    try {
      expect(engine.isQuietHours()).toBe(true);
      expect(await engine.runHeartbeat("heartbeat")).toBeNull();
      expect(turns).toBe(0);
      expect(await engine.runHeartbeat("manual")).not.toBeNull();
      expect(turns).toBe(1);
      host.emitEvent({ type: "gmail.new", title: "Night mail", source: "gmail", fingerprint: `night-${Date.now()}` });
      expect(await engine.runHeartbeat("heartbeat")).not.toBeNull();
      expect(turns).toBe(2);
    } finally {
      repo.setSetting("pulse.quietStart", "23:00");
      repo.setSetting("pulse.quietEnd", "23:00");
    }
  });

  test("subscription window above 90%: no background turn until it resets", async () => {
    const { setCliRateLimit } = await import("@jarvis/core");
    let turns = 0;
    engine.setRunTurnForTests(async (req) => {
      turns += 1;
      await tool("stay_quiet").run(host.makeToolContext(req.actor, "pulse"), { reason: "Nothing." });
      return { status: "succeeded" };
    });
    client.sqlite.exec("UPDATE events SET handled_at = 1 WHERE handled_at IS NULL");
    const now = Date.now();
    const limit = (utilization: number, resetsAt: number) => ({ status: "allowed", type: "five_hour", resetsAt, windows: { five_hour: { utilization, resetsAt, status: "allowed" } }, observedAt: now });
    try {
      setCliRateLimit(limit(0.93, now + 3_600_000));
      expect(engine.subscriptionNearlySpent(now)).toBe(true);
      expect(await engine.runHeartbeat("heartbeat")).toBeNull();
      expect(turns).toBe(0);
      // The window has reset since the reading was taken: the stale number no longer counts.
      setCliRateLimit(limit(0.93, now - 1_000));
      expect(engine.subscriptionNearlySpent(now)).toBe(false);
      setCliRateLimit(limit(0.4, now + 3_600_000));
      expect(engine.subscriptionNearlySpent(now)).toBe(false);
    } finally {
      setCliRateLimit(null);
    }
  });
});
