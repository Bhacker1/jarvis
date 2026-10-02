// Pure due/match logic with fixed dates — no DB, no timers.
import { describe, expect, test } from "bun:test";
import type { Protocol } from "@jarvis/shared";
import { MAX_PROTOCOL_CHAIN_DEPTH, chainDepthOf } from "../runner";
import { dueProtocols, eventTypeMatches, isCronDue, isIntervalDue, matchesEventTrigger, minuteKey, protocolsForEvent, wallClockIn } from "../scheduler";

const at = (iso: string) => new Date(iso);

function proto(over: Partial<Protocol> & { trigger: Protocol["trigger"] }): Protocol {
  return {
    id: over.id ?? `p_${Math.random().toString(36).slice(2, 8)}`,
    name: over.name ?? "test",
    goal: "",
    kind: "toolchain",
    definition: { kind: "toolchain", steps: [{ id: "a", tool: "noop", input: {}, onError: "stop" }] },
    policy: "ask",
    status: over.status ?? "active",
    createdBy: "user",
    createdAt: 0,
    updatedAt: 0,
    lastRunAt: over.lastRunAt ?? null,
    runCount: 0,
    ...over,
  };
}

describe("cron due logic", () => {
  test("fires when the expression matches the minute and never ran", () => {
    // 2026-03-02 is a Monday. Use local time to match the matcher's local getters.
    const now = new Date(2026, 2, 2, 8, 0, 10);
    expect(isCronDue("0 8 * * 1-5", now, null)).toBe(true);
    expect(isCronDue("0 9 * * *", now, null)).toBe(false);
    expect(isCronDue("*/15 * * * *", new Date(2026, 2, 2, 8, 30, 0), null)).toBe(true);
    expect(isCronDue("*/15 * * * *", new Date(2026, 2, 2, 8, 31, 0), null)).toBe(false);
  });

  test("dedupes within the same minute via lastRunAt, fires again next match", () => {
    const now = new Date(2026, 2, 2, 8, 0, 10);
    const earlierThisMinute = new Date(2026, 2, 2, 8, 0, 2).getTime();
    expect(isCronDue("0 8 * * *", now, earlierThisMinute)).toBe(false);
    const yesterday = new Date(2026, 2, 1, 8, 0, 2).getTime();
    expect(isCronDue("0 8 * * *", now, yesterday)).toBe(true);
    expect(minuteKey(now.getTime())).toBe(minuteKey(earlierThisMinute));
  });

  test("catches up a matching minute that no tick saw (sleep/stall), bounded to one hour", () => {
    // 07:59:50 tick, machine sleeps, next tick 08:04:10 → 08:00 is caught up once.
    const prev = new Date(2026, 2, 2, 7, 59, 50).getTime();
    const wake = new Date(2026, 2, 2, 8, 4, 10);
    expect(isCronDue("0 8 * * *", wake, null, null, prev)).toBe(true);
    // but not when the protocol already ran inside the gap (manual run), nor without a previous tick
    expect(isCronDue("0 8 * * *", wake, new Date(2026, 2, 2, 8, 1, 0).getTime(), null, prev)).toBe(false);
    expect(isCronDue("0 8 * * *", wake, null, null, null)).toBe(false);
    // a day-long sleep does not replay yesterday's 08:00
    const dayAgo = new Date(2026, 2, 1, 7, 59, 50).getTime();
    expect(isCronDue("0 8 * * *", new Date(2026, 2, 2, 10, 0, 10), null, null, dayAgo)).toBe(false);
    // the current minute is handled by the direct match, never double-counted
    expect(isCronDue("0 8 * * *", new Date(2026, 2, 2, 8, 0, 10), null, null, new Date(2026, 2, 2, 7, 59, 40).getTime())).toBe(true);
  });

  test("DST fall-back: a fixed-time job fires once across the repeated wall-clock hour", () => {
    // America/New_York 2026-11-01: 01:30 EDT = 05:30Z, 01:30 EST = 06:30Z.
    const first = new Date(Date.UTC(2026, 10, 1, 5, 30, 5));
    const second = new Date(Date.UTC(2026, 10, 1, 6, 30, 5));
    expect(isCronDue("30 1 * * *", first, null, "America/New_York")).toBe(true);
    expect(isCronDue("30 1 * * *", second, first.getTime(), "America/New_York")).toBe(false);
    // an every-minute job keeps running through the repeated hour
    expect(isCronDue("* * * * *", second, first.getTime(), "America/New_York")).toBe(true);
  });

  test("DST spring-forward: a job inside the skipped hour runs once, right after the jump", () => {
    // America/New_York 2026-03-08: 01:59:59 EST → 03:00:00 EDT (07:00Z). 02:30 never exists.
    const afterJump = new Date(Date.UTC(2026, 2, 8, 7, 0, 10));
    expect(isCronDue("30 2 * * *", afterJump, null, "America/New_York")).toBe(true);
    expect(isCronDue("30 2 * * *", new Date(Date.UTC(2026, 2, 8, 7, 1, 10)), null, "America/New_York")).toBe(false);
    expect(isCronDue("30 2 * * *", new Date(Date.UTC(2026, 2, 8, 6, 59, 40)), null, "America/New_York")).toBe(false);
    // an ordinary day is untouched
    expect(isCronDue("30 2 * * *", new Date(Date.UTC(2026, 2, 9, 7, 0, 10)), null, "America/New_York")).toBe(false);
    expect(isCronDue("30 2 * * *", new Date(Date.UTC(2026, 2, 9, 6, 30, 10)), null, "America/New_York")).toBe(true);
  });

  test("invalid expressions are never due", () => {
    expect(isCronDue("not a cron", new Date(), null)).toBe(false);
  });

  test("wallClockIn shifts to the user's timezone", () => {
    const utcMidnight = at("2026-06-15T00:00:00Z");
    const tokyo = wallClockIn(utcMidnight, "Asia/Tokyo");
    expect(tokyo.getHours()).toBe(9);
    expect(tokyo.getMinutes()).toBe(0);
    const ny = wallClockIn(utcMidnight, "America/New_York");
    expect(ny.getHours()).toBe(20); // EDT
    expect(ny.getDate()).toBe(14);
    // 09:00 Tokyo cron is due at 00:00Z
    expect(isCronDue("0 9 * * *", utcMidnight, null, "Asia/Tokyo")).toBe(true);
    expect(isCronDue("0 9 * * *", utcMidnight, null, "America/New_York")).toBe(false);
    // unknown tz falls back to the date itself
    expect(wallClockIn(utcMidnight, "Mars/Olympus").getTime()).toBe(utcMidnight.getTime());
  });
});

describe("interval due logic", () => {
  test("due when never run or after the period elapsed", () => {
    const now = at("2026-01-01T12:00:00Z").getTime();
    expect(isIntervalDue(15 * 60_000, now, null)).toBe(true);
    expect(isIntervalDue(15 * 60_000, now, now - 14 * 60_000)).toBe(false);
    expect(isIntervalDue(15 * 60_000, now, now - 15 * 60_000)).toBe(true);
    // lastRunAt is stamped a few ms after the tick that started the run: still due on the tick exactly everyMs later
    expect(isIntervalDue(60_000, now, now - 60_000 + 5)).toBe(true);
    expect(isIntervalDue(60_000, now, now - 30_000)).toBe(false);
    expect(isIntervalDue(60_000, now, now - 44_000)).toBe(false);
    expect(isIntervalDue(60_000, now, now - 45_000)).toBe(true);
    expect(isIntervalDue(15 * 60_000, now, now - 60 * 60_000)).toBe(true);
    expect(isIntervalDue(0, now, null)).toBe(false);
    expect(isIntervalDue(Number.NaN, now, null)).toBe(false);
  });
});

describe("event trigger matching", () => {
  test("type patterns: exact, prefix, wildcard", () => {
    expect(eventTypeMatches("gmail.new", "gmail.new")).toBe(true);
    expect(eventTypeMatches("gmail.new", "gmail.important")).toBe(false);
    expect(eventTypeMatches("gmail.*", "gmail.new")).toBe(true);
    expect(eventTypeMatches("gmail.*", "gmail")).toBe(false);
    expect(eventTypeMatches("gmail.*", "gmailx.new")).toBe(false);
    expect(eventTypeMatches("*", "anything.at.all")).toBe(true);
    expect(eventTypeMatches("", "x")).toBe(false);
  });

  test("filter on event.data with dotted paths and event.* paths", () => {
    const trigger = { type: "event" as const, eventType: "gmail.*", filter: { "from.domain": "acme.com", important: true } };
    const ev = { type: "gmail.new", data: { from: { domain: "acme.com", name: "Bob" }, important: true }, urgency: "high" as const };
    expect(matchesEventTrigger(trigger, ev)).toBe(true);
    expect(matchesEventTrigger(trigger, { type: "gmail.new", data: { from: { domain: "other.com" }, important: true } })).toBe(false);
    expect(matchesEventTrigger(trigger, { type: "gmail.new", data: { from: { domain: "acme.com" }, important: false } })).toBe(false);
    expect(matchesEventTrigger(trigger, { type: "calendar.upcoming", data: { from: { domain: "acme.com" }, important: true } })).toBe(false);
    expect(matchesEventTrigger({ type: "event", eventType: "gmail.*", filter: { "event.urgency": "high" } }, ev)).toBe(true);
    expect(matchesEventTrigger({ type: "event", eventType: "gmail.*", filter: { "event.urgency": "low" } }, ev)).toBe(false);
    // string/number coercion for primitives, deep equality for objects
    expect(matchesEventTrigger({ type: "event", eventType: "x", filter: { n: "5" } }, { type: "x", data: { n: 5 } })).toBe(true);
    expect(matchesEventTrigger({ type: "event", eventType: "x", filter: { o: { a: 1 } } }, { type: "x", data: { o: { a: 1 } } })).toBe(true);
    // non-event triggers never match
    expect(matchesEventTrigger({ type: "manual" }, ev)).toBe(false);
    expect(matchesEventTrigger(null, ev)).toBe(false);
  });
});

describe("dueProtocols / protocolsForEvent", () => {
  test("only active, non-busy protocols with a due trigger are selected", () => {
    const now = new Date(2026, 2, 2, 8, 0, 5);
    const list: Protocol[] = [
      proto({ id: "cron-ok", trigger: { type: "cron", expr: "0 8 * * *" } }),
      proto({ id: "cron-paused", status: "paused", trigger: { type: "cron", expr: "0 8 * * *" } }),
      proto({ id: "cron-draft", status: "draft", trigger: { type: "cron", expr: "0 8 * * *" } }),
      proto({ id: "cron-busy", trigger: { type: "cron", expr: "0 8 * * *" } }),
      proto({ id: "cron-ran", trigger: { type: "cron", expr: "0 8 * * *" }, lastRunAt: now.getTime() - 3_000 }),
      proto({ id: "interval-ok", trigger: { type: "interval", everyMs: 60_000 }, lastRunAt: now.getTime() - 61_000 }),
      proto({ id: "interval-wait", trigger: { type: "interval", everyMs: 60_000 }, lastRunAt: now.getTime() - 10_000 }),
      proto({ id: "manual", trigger: { type: "manual" } }),
      proto({ id: "event", trigger: { type: "event", eventType: "x" } }),
    ];
    const due = dueProtocols(list, now, null, (id) => id === "cron-busy");
    expect(due.map((d) => `${d.protocol.id}:${d.trigger}`).sort()).toEqual(["cron-ok:cron", "interval-ok:interval"]);
  });

  test("event fan-out skips self-triggering and busy protocols", () => {
    const list: Protocol[] = [
      proto({ id: "a", trigger: { type: "event", eventType: "protocol.*" } }),
      proto({ id: "b", trigger: { type: "event", eventType: "protocol.failed" } }),
      proto({ id: "c", trigger: { type: "event", eventType: "gmail.*" } }),
      proto({ id: "d", status: "paused", trigger: { type: "event", eventType: "protocol.*" } }),
    ];
    const ev = { id: "e1", type: "protocol.failed", title: "x", source: "protocols", at: 0, data: { protocolId: "a" } };
    expect(protocolsForEvent(list, ev, () => false).map((p) => p.id)).toEqual(["b"]);
    // Wildcard subscriptions never see protocol.* events; only the exact type does.
    expect(protocolsForEvent(list, { ...ev, data: { protocolId: "zzz" } }, (id) => id === "b").map((p) => p.id)).toEqual([]);
    expect(protocolsForEvent(list, { ...ev, data: { protocolId: "zzz" } }, () => false).map((p) => p.id)).toEqual(["b"]);
    expect(protocolsForEvent(list, { ...ev, type: "gmail.new", data: {} }, () => false).map((p) => p.id)).toEqual(["c"]);
  });

  test("protocol→protocol chains stop at MAX_PROTOCOL_CHAIN_DEPTH (no ping-pong storm)", () => {
    const list: Protocol[] = [
      proto({ id: "a", trigger: { type: "event", eventType: "protocol.finished" } }),
      proto({ id: "b", trigger: { type: "event", eventType: "protocol.finished" } }),
    ];
    const ev = (protocolId: string, chainDepth: number) => ({ id: "e", type: "protocol.finished", title: "x", source: "protocols", at: 0, data: { protocolId, chainDepth } });
    expect(chainDepthOf(ev("a", 2))).toBe(2);
    expect(chainDepthOf({ type: "protocol.finished", data: {} })).toBe(1);
    expect(chainDepthOf({ type: "gmail.new", data: {} })).toBe(0);
    expect(protocolsForEvent(list, ev("a", 1), () => false).map((p) => p.id)).toEqual(["b"]);
    expect(protocolsForEvent(list, ev("b", 2), () => false).map((p) => p.id)).toEqual(["a"]);
    expect(protocolsForEvent(list, ev("a", MAX_PROTOCOL_CHAIN_DEPTH), () => false)).toEqual([]);
  });
});
