import { describe, expect, test } from "bun:test";
import { dayKey, formatHHMM, hourBucket, inQuietWindow, isQuietAt, localMinutes, parseHHMM, quietStatus } from "../quiet";

// A fixed instant: 2026-10-01T03:15:00Z. In America/New_York (EDT, -4) that is 23:15 on Sep 30.
const T = Date.UTC(2026, 9, 1, 3, 15, 0);

describe("parseHHMM / formatHHMM", () => {
  test("parses valid and rejects invalid", () => {
    expect(parseHHMM("23:00")).toBe(23 * 60);
    expect(parseHHMM("07:30")).toBe(7 * 60 + 30);
    expect(parseHHMM("7:05")).toBe(7 * 60 + 5);
    expect(parseHHMM("24:00")).toBeNull();
    expect(parseHHMM("23:60")).toBeNull();
    expect(parseHHMM("")).toBeNull();
    expect(parseHHMM(undefined)).toBeNull();
    expect(formatHHMM(7 * 60 + 30)).toBe("07:30");
    expect(formatHHMM(1440)).toBe("00:00");
  });
});

describe("inQuietWindow", () => {
  const start = parseHHMM("23:00")!;
  const end = parseHHMM("07:30")!;
  test("wraps midnight", () => {
    expect(inQuietWindow(parseHHMM("23:00")!, start, end)).toBe(true);
    expect(inQuietWindow(parseHHMM("23:59")!, start, end)).toBe(true);
    expect(inQuietWindow(parseHHMM("00:00")!, start, end)).toBe(true);
    expect(inQuietWindow(parseHHMM("03:00")!, start, end)).toBe(true);
    expect(inQuietWindow(parseHHMM("07:29")!, start, end)).toBe(true);
    expect(inQuietWindow(parseHHMM("07:30")!, start, end)).toBe(false);
    expect(inQuietWindow(parseHHMM("12:00")!, start, end)).toBe(false);
    expect(inQuietWindow(parseHHMM("22:59")!, start, end)).toBe(false);
  });
  test("same-day window", () => {
    const s = parseHHMM("13:00")!;
    const e = parseHHMM("14:00")!;
    expect(inQuietWindow(parseHHMM("13:30")!, s, e)).toBe(true);
    expect(inQuietWindow(parseHHMM("14:00")!, s, e)).toBe(false);
    expect(inQuietWindow(parseHHMM("12:59")!, s, e)).toBe(false);
  });
  test("start === end disables quiet hours", () => {
    expect(inQuietWindow(600, 600, 600)).toBe(false);
  });
});

describe("timezone-aware helpers", () => {
  test("localMinutes / hourBucket / dayKey respect the zone", () => {
    expect(localMinutes(T, "UTC")).toBe(3 * 60 + 15);
    expect(localMinutes(T, "America/New_York")).toBe(23 * 60 + 15);
    expect(hourBucket(T, "UTC")).toBe("2026-10-01T03");
    expect(hourBucket(T, "America/New_York")).toBe("2026-09-30T23");
    expect(dayKey(T, "Europe/London")).toBe("2026-10-01");
    // same hour → same bucket; next hour → different bucket
    expect(hourBucket(T + 44 * 60_000, "UTC")).toBe(hourBucket(T, "UTC"));
    expect(hourBucket(T + 45 * 60_000, "UTC")).not.toBe(hourBucket(T, "UTC"));
  });
  test("unknown timezone falls back without throwing", () => {
    expect(() => localMinutes(T, "Not/AZone")).not.toThrow();
  });
});

describe("quietStatus", () => {
  const cfg = { quietStart: "23:00", quietEnd: "07:30", timezone: "America/New_York" };
  test("inside the wrapped window → quiet until the window end", () => {
    const s = quietStatus(cfg, T);
    expect(s.quiet).toBe(true);
    expect(s.reason).toBe("window");
    // 23:15 → 07:30 is 8h15m
    expect(s.until).toBe(T + (8 * 60 + 15) * 60_000);
    expect(s.window).toEqual({ start: "23:00", end: "07:30", enabled: true });
  });
  test("outside the window → not quiet", () => {
    const noon = Date.UTC(2026, 9, 1, 16, 0, 0); // 12:00 EDT
    expect(quietStatus(cfg, noon).quiet).toBe(false);
    expect(isQuietAt(cfg, noon)).toBe(false);
  });
  test("snooze makes it quiet outside the window, and extends inside it", () => {
    const noon = Date.UTC(2026, 9, 1, 16, 0, 0);
    const s = quietStatus({ ...cfg, quietUntil: noon + 60 * 60_000 }, noon);
    expect(s.quiet).toBe(true);
    expect(s.reason).toBe("snooze");
    expect(s.until).toBe(noon + 60 * 60_000);
    // expired snooze is ignored
    expect(quietStatus({ ...cfg, quietUntil: noon - 1 }, noon).quiet).toBe(false);
    // inside window, a longer snooze wins
    const long = quietStatus({ ...cfg, quietUntil: T + 20 * 60 * 60_000 }, T);
    expect(long.reason).toBe("window");
    expect(long.until).toBe(T + 20 * 60 * 60_000);
  });
  test("disabled window", () => {
    const s = quietStatus({ quietStart: "08:00", quietEnd: "08:00", timezone: "UTC" }, T);
    expect(s.quiet).toBe(false);
    expect(s.window.enabled).toBe(false);
  });
  test("malformed config never throws and is treated as disabled", () => {
    const s = quietStatus({ quietStart: "nope", quietEnd: "07:30", timezone: "UTC" }, T);
    expect(s.quiet).toBe(false);
  });
});
