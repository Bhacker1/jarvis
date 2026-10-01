import { describe, expect, test } from "bun:test";
import { CronParseError, describeCron, isValidCron, matches, next, parseCron } from "../util/cron";

// All assertions use UTC so they are independent of the machine's timezone.
const utc = { utc: true };
const at = (iso: string) => new Date(iso);

describe("parseCron", () => {
  test("wildcards and basic fields", () => {
    const s = parseCron("* * * * *");
    expect(s.minutes.size).toBe(60);
    expect(s.hours.size).toBe(24);
    expect(s.daysOfMonth.size).toBe(31);
    expect(s.months.size).toBe(12);
    expect(s.daysOfWeek.size).toBe(7);
    expect(s.domWildcard && s.dowWildcard).toBe(true);
  });

  test("lists, ranges, steps", () => {
    const s = parseCron("0,30 9-17 */10 1-6/2 1-5");
    expect([...s.minutes]).toEqual([0, 30]);
    expect([...s.hours]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect([...s.daysOfMonth]).toEqual([1, 11, 21, 31]);
    expect([...s.months]).toEqual([1, 3, 5]);
    expect([...s.daysOfWeek]).toEqual([1, 2, 3, 4, 5]);
    expect(s.domWildcard).toBe(false); // */10 is a restriction, not a wildcard
  });

  test("names for month and day-of-week; 7 = Sunday", () => {
    const s = parseCron("0 8 * jan,Mar-may mon-fri,SUN");
    expect([...s.months]).toEqual([1, 3, 4, 5]);
    expect([...s.daysOfWeek].sort()).toEqual([0, 1, 2, 3, 4, 5]);
    expect([...parseCron("0 0 * * 7").daysOfWeek]).toEqual([0]);
  });

  test("aliases", () => {
    expect(parseCron("@daily").expression).toBe("0 0 * * *");
    expect(parseCron("@hourly").expression).toBe("0 * * * *");
    expect(parseCron("@weekly").daysOfWeek.has(0)).toBe(true);
  });

  test("invalid expressions throw CronParseError with context", () => {
    for (const bad of ["* * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 8", "a * * * *", "*/0 * * * *", "5-1 * * * *", "1//2 * * * *", "", "1,,2 * * * *"]) {
      expect(() => parseCron(bad)).toThrow(CronParseError);
    }
    expect(isValidCron("0 9 * * 1-5")).toBe(true);
    expect(isValidCron("nope")).toBe(false);
  });
});

describe("matches", () => {
  test("minute/hour match", () => {
    expect(matches("30 9 * * *", at("2026-10-01T09:30:15Z"), utc)).toBe(true);
    expect(matches("30 9 * * *", at("2026-10-01T09:31:00Z"), utc)).toBe(false);
    expect(matches("*/15 * * * *", at("2026-10-01T12:45:00Z"), utc)).toBe(true);
    expect(matches("*/15 * * * *", at("2026-10-01T12:50:00Z"), utc)).toBe(false);
  });

  test("weekday restriction (2026-10-01 is a Thursday)", () => {
    expect(matches("0 9 * * 1-5", at("2026-10-01T09:00:00Z"), utc)).toBe(true);
    expect(matches("0 9 * * 1-5", at("2026-10-03T09:00:00Z"), utc)).toBe(false); // Saturday
    expect(matches("0 9 * * sat", at("2026-10-03T09:00:00Z"), utc)).toBe(true);
  });

  test("vixie OR semantics when both dom and dow are restricted", () => {
    // 2026-10-01 is Thursday (dow 4) and the 1st.
    expect(matches("0 0 1 * 1", at("2026-10-01T00:00:00Z"), utc)).toBe(true); // dom matches
    expect(matches("0 0 15 * 4", at("2026-10-01T00:00:00Z"), utc)).toBe(true); // dow matches
    expect(matches("0 0 15 * 1", at("2026-10-01T00:00:00Z"), utc)).toBe(false); // neither
  });

  test("month restriction", () => {
    expect(matches("0 0 1 jan *", at("2026-01-01T00:00:00Z"), utc)).toBe(true);
    expect(matches("0 0 1 jan *", at("2026-02-01T00:00:00Z"), utc)).toBe(false);
  });
});

describe("next", () => {
  test("is strictly after `after`, rounded to the minute", () => {
    const n = next("* * * * *", at("2026-10-01T09:00:30Z"), utc);
    expect(n?.toISOString()).toBe("2026-10-01T09:01:00.000Z");
    const same = next("0 9 * * *", at("2026-10-01T09:00:00Z"), utc);
    expect(same?.toISOString()).toBe("2026-10-02T09:00:00.000Z");
  });

  test("daily at 09:00 from before/after the hour", () => {
    expect(next("0 9 * * *", at("2026-10-01T08:59:00Z"), utc)?.toISOString()).toBe("2026-10-01T09:00:00.000Z");
    expect(next("0 9 * * *", at("2026-10-01T09:00:01Z"), utc)?.toISOString()).toBe("2026-10-02T09:00:00.000Z");
  });

  test("weekdays only skips the weekend", () => {
    // Friday 2026-10-02 after 09:00 → Monday 2026-10-05
    expect(next("0 9 * * 1-5", at("2026-10-02T10:00:00Z"), utc)?.toISOString()).toBe("2026-10-05T09:00:00.000Z");
  });

  test("monthly on the 31st skips short months", () => {
    expect(next("0 0 31 * *", at("2026-10-31T01:00:00Z"), utc)?.toISOString()).toBe("2026-12-31T00:00:00.000Z");
  });

  test("yearly schedules are found within 366 days; impossible ones return null", () => {
    expect(next("0 0 1 1 *", at("2026-10-01T00:00:00Z"), utc)?.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(next("0 0 29 2 *", at("2026-03-01T00:00:00Z"), utc)).toBeNull(); // next Feb 29 is 2028, > 366 days away
    expect(next("0 0 29 2 *", at("2027-03-01T00:00:00Z"), utc)?.toISOString()).toBe("2028-02-29T00:00:00.000Z"); // 365 days: found
    expect(next("0 0 30 2 *", at("2026-10-01T00:00:00Z"), utc)).toBeNull(); // never
  });

  test("every 15 minutes picks the next slot in the same hour", () => {
    expect(next("*/15 * * * *", at("2026-10-01T09:16:00Z"), utc)?.toISOString()).toBe("2026-10-01T09:30:00.000Z");
    expect(next("*/15 * * * *", at("2026-10-01T09:45:00Z"), utc)?.toISOString()).toBe("2026-10-01T10:00:00.000Z");
  });

  test("the returned date always matches the schedule", () => {
    const schedules = ["*/7 3,15 * * *", "5 */6 1,15 * *", "0 12 * * 1,3,5", "30 23 L 2 *".replace("L", "28")];
    let after = at("2026-10-01T00:00:00Z");
    for (const s of schedules) {
      for (let i = 0; i < 5; i++) {
        const n = next(s, after, utc);
        expect(n).not.toBeNull();
        expect(matches(s, n!, utc)).toBe(true);
        expect(n!.getTime()).toBeGreaterThan(after.getTime());
        after = n!;
      }
    }
  });

  test("local-time mode works too (sanity)", () => {
    const base = new Date(2026, 9, 1, 8, 0, 0);
    const n = next("0 9 * * *", base);
    expect(n?.getHours()).toBe(9);
    expect(n?.getMinutes()).toBe(0);
    expect(n?.getDate()).toBe(1);
  });
});

describe("describeCron", () => {
  test("common shapes", () => {
    expect(describeCron("0 9 * * *")).toBe("every day at 09:00");
    expect(describeCron("30 7 * * 1-5")).toBe("weekdays at 07:30");
    expect(describeCron("0 18 * * fri")).toBe("Fri at 18:00");
    expect(describeCron("0 0 1 * *")).toBe("day 1 of every month at 00:00");
    expect(describeCron("*/15 * * * *")).toBe("every 15 minutes");
    expect(describeCron("* * * * *")).toBe("every minute");
    expect(describeCron("5 * * * *")).toBe("hourly at :05");
    expect(describeCron("0 9 1 1 *")).toBe("cron 0 9 1 1 *");
  });
});
