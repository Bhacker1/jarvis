import { describe, expect, test } from "bun:test";
import type { JarvisEvent, Pulse } from "@jarvis/shared";
import { buildGuidance, deriveDecision, deriveText, emptyFlags, hasBriefing, isHeartbeatOnly, renderEvents } from "../render";
import { quietStatus } from "../quiet";

const NOW = Date.UTC(2026, 9, 1, 15, 0, 0);

function ev(partial: Partial<JarvisEvent> & { type: string; title: string }): JarvisEvent {
  return { id: partial.id ?? `e-${partial.type}`, source: "test", at: NOW - 5 * 60_000, ...partial };
}

describe("renderEvents", () => {
  test("renders type/title/urgency/time/data", () => {
    const text = renderEvents(
      [
        ev({ type: "calendar.upcoming", title: "Standup", urgency: "normal", data: { startsIn: 20 }, source: "gcal" }),
        ev({ type: "system.battery_low", title: "Battery 12%", urgency: "high", at: NOW - 90_000 }),
      ],
      { now: NOW, timezone: "UTC" },
    );
    expect(text).toContain("## Events (2)");
    expect(text).toContain("1. [normal] calendar.upcoming — Standup");
    expect(text).toContain("source: gcal");
    expect(text).toContain("14:55, 5 min ago");
    expect(text).toContain('data: {"startsIn":20}');
    expect(text).toContain("2. [high] system.battery_low — Battery 12%");
    expect(text).toContain("2 min ago");
  });
  test("clips data and handles empty", () => {
    expect(renderEvents([], { now: NOW })).toBe("No new events.");
    const big = renderEvents([ev({ type: "x.y", title: "t", data: { blob: "a".repeat(5000) } })], { now: NOW, maxDataChars: 100 });
    const dataLine = big.split("\n").find((l) => l.includes("data:"))!;
    expect(dataLine.length).toBeLessThan(120);
    expect(dataLine.endsWith("…")).toBe(true);
  });
  test("heartbeat / briefing predicates", () => {
    expect(isHeartbeatOnly([ev({ type: "pulse.heartbeat", title: "Heartbeat" })])).toBe(true);
    expect(isHeartbeatOnly([ev({ type: "pulse.heartbeat", title: "Heartbeat" }), ev({ type: "gmail.new", title: "x" })])).toBe(false);
    expect(isHeartbeatOnly([])).toBe(false);
    expect(hasBriefing([ev({ type: "briefing.due", title: "Daily briefing" })])).toBe(true);
  });
});

describe("deriveDecision", () => {
  test("maps flags to the stored decision string", () => {
    expect(deriveDecision(emptyFlags())).toBe("stay_quiet");
    expect(deriveDecision({ ...emptyFlags(), stayQuietReason: "nothing new" })).toBe("stay_quiet");
    expect(deriveDecision({ ...emptyFlags(), notified: true, channels: ["web"] })).toBe("notify");
    expect(deriveDecision({ ...emptyFlags(), notified: true, acted: ["create_task"] })).toBe("notify+create_task");
    expect(deriveDecision({ ...emptyFlags(), suppressed: true })).toBe("quiet_hours");
    expect(deriveDecision({ ...emptyFlags(), acted: ["create_task", "create_task", "remember"] })).toBe("acted:create_task+remember");
    expect(deriveDecision({ ...emptyFlags(), followups: 1 })).toBe("acted:schedule_followup");
    expect(deriveDecision({ ...emptyFlags(), errored: true, errorMessage: "boom" })).toBe("error");
    // a notification that went out before the turn errored still counts as notify
    expect(deriveDecision({ ...emptyFlags(), errored: true, notified: true })).toBe("notify");
  });
  test("notifying decisions always start with 'notify' (lastNotifyingPulse LIKE 'notify%')", () => {
    for (const f of [
      { ...emptyFlags(), notified: true },
      { ...emptyFlags(), notified: true, acted: ["run_protocol"], followups: 2 },
    ]) {
      expect(deriveDecision(f).startsWith("notify")).toBe(true);
    }
  });
  test("deriveText prefers the notification, then the reason, then prose", () => {
    expect(deriveText({ ...emptyFlags(), notified: true, notifyText: "Hello" }, "ignored")).toBe("Hello");
    expect(deriveText({ ...emptyFlags(), stayQuietReason: "quiet" }, "prose")).toBe("quiet");
    expect(deriveText({ ...emptyFlags(), errored: true, errorMessage: "err" }, "prose")).toBe("err");
    expect(deriveText(emptyFlags(), "  some prose ")).toBe("some prose");
    expect(deriveText(emptyFlags(), "")).toBeNull();
  });
});

describe("buildGuidance", () => {
  const last: Pulse = {
    id: "p1",
    events: [],
    decision: "notify",
    text: "Your 3pm moved to 4pm.",
    channel: "web",
    model: null,
    createdAt: NOW - 12 * 60_000,
  };
  test("mentions quiet hours, last notification, fingerprints, briefing + heartbeat rules", () => {
    const quiet = quietStatus({ quietStart: "14:00", quietEnd: "16:00", timezone: "UTC" }, NOW);
    const g = buildGuidance({
      quiet,
      lastNotifying: last,
      notifiedFingerprints: ["gmail.new:abc", "calendar.upcoming:standup"],
      heartbeatOnly: true,
      briefing: true,
      now: NOW,
      timezone: "UTC",
      channels: ["web", "push"],
    });
    expect(g).toContain("QUIET HOURS ARE ACTIVE until about 16:00");
    expect(g).toContain("12 min ago");
    expect(g).toContain("Your 3pm moved to 4pm.");
    expect(g).toContain("gmail.new:abc; calendar.upcoming:standup");
    expect(g).toContain("briefing.due");
    expect(g).toContain("only a heartbeat");
    expect(g).toContain("at most once per pulse");
    expect(g).toContain("web, push");
    expect(g).toContain("Current time: 15:00");
  });
  test("inactive quiet hours and no prior notification", () => {
    const quiet = quietStatus({ quietStart: "23:00", quietEnd: "07:00", timezone: "UTC" }, NOW);
    const g = buildGuidance({ quiet, lastNotifying: null, notifiedFingerprints: [], heartbeatOnly: false, briefing: false, now: NOW, timezone: "UTC", channels: [] });
    expect(g).toContain("Quiet hours are not active now (window 23:00–07:00)");
    expect(g).toContain("Nothing has been notified recently");
    expect(g).not.toContain("briefing.due");
    expect(g).not.toContain("only a heartbeat");
  });
});
