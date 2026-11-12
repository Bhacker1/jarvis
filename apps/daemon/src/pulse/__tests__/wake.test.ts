// Token diet: which events may wake a pulse turn (item 1). Noise is still stored
// (Pulse feed) but never causes a model call on its own.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = `${process.env.TMPDIR || "/tmp"}/jarvis-test-pulse-wake-${process.pid}`;
fs.mkdirSync(process.env.JARVIS_DATA_DIR, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const repo = await import("../../db/repo");
const mk2 = await import("../../db/repo-mk2");
const host = await import("../../core/host");
const engine = await import("../engine");
const { wakeDecision, failureKey, normaliseErrorText, FAILURE_WAKE_WINDOW_MS, FAILURE_WAKES_SETTING } = await import("../wake");

const H = 60 * 60 * 1000;
const finished = (urgency: "low" | "normal" | "high" = "low") => ({
  type: "protocol.finished",
  title: 'Protocol "Luke & Alex gate (no-model check)" finished',
  source: "protocols",
  urgency,
  data: { protocolId: "3dd7aadf", runId: `r${Math.random()}`, status: "succeeded", output: "messages=7 newFromLukeOrAlex=0\nidle — no model call\n" },
});
const failed = (error = "exit code 1", output = "gmail_search failed: gmail_search failed: Bad Request\n", protocolId = "b3b8fe00") => ({
  type: "protocol.failed",
  title: 'Protocol "Gmail watch → Telegram" failed',
  source: "protocols",
  urgency: "normal" as const,
  data: { protocolId, runId: `r${Math.random()}`, status: "failed", error, output },
});
const pairing = (channel = "imessage") => ({
  type: "channel.pairing_requested",
  title: "iMessage pairing request",
  source: `channel:${channel}`,
  urgency: "normal" as const,
  data: { channel, senderId: "+18608760399", code: "064727" },
});

describe("wakeDecision (pure)", () => {
  const never = { now: 1_000 * H, lastWakeAt: () => null };
  test("a successful low-urgency protocol run never wakes; a high-urgency finish still does", () => {
    expect(wakeDecision(finished("low"), never)).toMatchObject({ wake: false });
    expect(wakeDecision({ ...finished("low"), urgency: undefined }, never)).toMatchObject({ wake: false });
    expect(wakeDecision(finished("high"), never)).toMatchObject({ wake: true });
  });
  test("iMessage pairing requests never wake (hub channel and Mac-node proxies); other channels still do", () => {
    expect(wakeDecision(pairing("imessage"), never)).toMatchObject({ wake: false });
    expect(wakeDecision(pairing("imessage__studio-mac"), never)).toMatchObject({ wake: false });
    expect(wakeDecision(pairing("telegram"), never)).toMatchObject({ wake: true });
  });
  test("repeated identical failures wake at most once per 6 h", () => {
    const key = failureKey(failed())!;
    expect(key).toContain("b3b8fe00");
    expect(key).toContain("Bad Request");
    const at = (last: number) => ({ now: 100 * H, lastWakeAt: (k: string) => (k === key ? last : null) });
    expect(wakeDecision(failed(), at(100 * H - 15 * 60_000))).toMatchObject({ wake: false });
    expect(wakeDecision(failed(), at(100 * H - FAILURE_WAKE_WINDOW_MS - 1))).toMatchObject({ wake: true, failureKey: key });
    // A different error, or the same error on another protocol, is a new failure.
    expect(wakeDecision(failed("exit code 1", "Unauthorized"), at(100 * H - 60_000))).toMatchObject({ wake: true });
    expect(wakeDecision(failed(undefined, undefined, "other"), at(100 * H - 60_000))).toMatchObject({ wake: true });
  });
  test("volatile bits do not make identical failures look different", () => {
    expect(normaliseErrorText("failed at 2026-11-12T13:02:00.123Z (run 95ba7f41-2d66-4c7b-8f08-307a085b4874)")).toBe("failed at <time> (run <id>)");
    expect(failureKey(failed("exit code 1", "at 2026-11-12T13:02:00Z: Bad Request"))).toBe(failureKey(failed("exit code 1", "at 2026-11-12T13:17:00Z: Bad Request")));
  });
  test("ordinary events wake", () => {
    expect(wakeDecision({ type: "gmail.new", urgency: "normal", source: "gmail", data: {} }, never)).toEqual({ wake: true });
  });
});

describe("engine listener", () => {
  beforeAll(async () => {
    repo.setSetting("pulse.debounceSec", 600); // a scheduled turn stays pending for the test
    repo.setSetting(FAILURE_WAKES_SETTING, {});
    // Other test files share this process/DB: start from an empty backlog and a stopped engine.
    await engine.stopPulse();
    mk2.markEventsHandled(mk2.listUnhandledEvents(10_000).map((e) => e.id));
    await engine.startPulse();
  });
  afterAll(async () => {
    await engine.stopPulse();
    fs.rmSync(process.env.JARVIS_DATA_DIR!, { recursive: true, force: true });
  });

  test("noise is recorded (event stored, marked handled) but schedules no pulse turn", () => {
    const e1 = host.emitEvent(finished())!;
    const e2 = host.emitEvent(pairing())!;
    expect(e1).not.toBeNull();
    expect(e2).not.toBeNull();
    expect(engine.engineStats().pendingTurn).toBe(false);
    expect(mk2.getEvent(e1.id)!.handledAt).not.toBeNull();
    expect(mk2.getEvent(e2.id)!.handledAt).not.toBeNull();
    expect(mk2.listEvents({ limit: 10 }).map((e) => e.id)).toEqual(expect.arrayContaining([e1.id, e2.id])); // still in the feed
    expect(mk2.countUnhandledEvents()).toBe(0);
  });

  test("the first failure wakes; the identical repeat 15 min later is recorded only (persisted window)", () => {
    const first = host.emitEvent(failed())!;
    expect(engine.engineStats().pendingTurn).toBe(true);
    expect(mk2.getEvent(first.id)!.handledAt).toBeNull();
    const wakes = repo.getSetting<Record<string, number>>(FAILURE_WAKES_SETTING, {});
    expect(Object.keys(wakes)).toEqual([failureKey(failed())!]);
    // The repeat (new run id) arrives while the first is still pending.
    const repeat = engine.admitEvent({ ...mk2.getEvent(first.id)!, id: "repeat", data: { ...failed().data } }, Date.now() + 15 * 60_000);
    expect(repeat).toMatchObject({ wake: false });
    const later = engine.admitEvent({ ...mk2.getEvent(first.id)!, id: "later", data: { ...failed().data } }, Date.now() + 7 * H);
    expect(later).toMatchObject({ wake: true });
  });
});
