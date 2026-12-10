// When the poller may sync each source. Pure functions, fixed instants.
import { describe, expect, test } from "bun:test";
import { CLASSROOM_INTERVAL_MS, POWERSCHOOL_INTERVAL_MS, classroomDue, inPowerschoolWindow, nextClassroomSyncAt, nextPowerschoolSyncAt, powerschoolDue } from "../schedule";
import { HOUR_MS, zonedEpoch } from "../time";

const TZ = "America/New_York";
const MIN = 60_000;
const ny = (y: number, m: number, d: number, h = 0, min = 0) => zonedEpoch(y, m, d, h, min, TZ);

describe("Classroom: every 30 minutes", () => {
  const now = ny(2026, 12, 10, 10, 0);

  test("the intervals are the ones in the spec", () => {
    expect(CLASSROOM_INTERVAL_MS).toBe(30 * MIN);
    expect(POWERSCHOOL_INTERVAL_MS).toBe(2 * HOUR_MS);
  });

  test("never tried: due now", () => {
    expect(nextClassroomSyncAt(null, now)).toBe(now);
    expect(classroomDue(null, now)).toBe(true);
  });

  test("due exactly 30 minutes after the last attempt, not a minute sooner", () => {
    expect(classroomDue(now - 29 * MIN, now)).toBe(false);
    expect(nextClassroomSyncAt(now - 29 * MIN, now)).toBe(now + MIN);
    expect(classroomDue(now - 30 * MIN, now)).toBe(true);
    expect(classroomDue(now - 5 * HOUR_MS, now)).toBe(true);
    expect(nextClassroomSyncAt(now - 5 * HOUR_MS, now)).toBe(now); // never in the past
  });

  test("runs at night too (it is one cheap API call, and the reminders respect quiet hours themselves)", () => {
    expect(classroomDue(null, ny(2026, 12, 11, 3, 0))).toBe(true);
  });
});

describe("PowerSchool: at most every 2 hours, 06:00–22:00 local", () => {
  test("the window is [06:00, 22:00) in the owner's timezone", () => {
    expect(inPowerschoolWindow(ny(2026, 12, 10, 5, 59), TZ)).toBe(false);
    expect(inPowerschoolWindow(ny(2026, 12, 10, 6, 0), TZ)).toBe(true);
    expect(inPowerschoolWindow(ny(2026, 12, 10, 21, 59), TZ)).toBe(true);
    expect(inPowerschoolWindow(ny(2026, 12, 10, 22, 0), TZ)).toBe(false);
    // The same instant is inside the window in New York and outside it in Los Angeles (03:30 there).
    const t = ny(2026, 12, 10, 6, 30);
    expect(inPowerschoolWindow(t, TZ)).toBe(true);
    expect(inPowerschoolWindow(t, "America/Los_Angeles")).toBe(false);
  });

  test("never tried: now inside the window, otherwise the next 06:00", () => {
    expect(nextPowerschoolSyncAt(null, ny(2026, 12, 10, 10, 0), TZ)).toBe(ny(2026, 12, 10, 10, 0));
    expect(nextPowerschoolSyncAt(null, ny(2026, 12, 10, 4, 0), TZ)).toBe(ny(2026, 12, 10, 6, 0));
    expect(nextPowerschoolSyncAt(null, ny(2026, 12, 10, 23, 30), TZ)).toBe(ny(2026, 12, 11, 6, 0));
    expect(powerschoolDue(null, ny(2026, 12, 10, 23, 30), TZ)).toBe(false);
    expect(powerschoolDue(null, ny(2026, 12, 10, 10, 0), TZ)).toBe(true);
  });

  test("two hours after the last attempt, pushed to 06:00 when that lands at night", () => {
    const last = ny(2026, 12, 10, 14, 0);
    expect(powerschoolDue(last, ny(2026, 12, 10, 15, 59), TZ)).toBe(false);
    expect(powerschoolDue(last, ny(2026, 12, 10, 16, 0), TZ)).toBe(true);
    expect(nextPowerschoolSyncAt(last, ny(2026, 12, 10, 14, 30), TZ)).toBe(ny(2026, 12, 10, 16, 0));
    // Last read at 20:30 → 22:30 is outside the window → tomorrow 06:00.
    expect(nextPowerschoolSyncAt(ny(2026, 12, 10, 20, 30), ny(2026, 12, 10, 21, 0), TZ)).toBe(ny(2026, 12, 11, 6, 0));
    expect(powerschoolDue(ny(2026, 12, 10, 20, 30), ny(2026, 12, 11, 5, 59), TZ)).toBe(false);
    expect(powerschoolDue(ny(2026, 12, 10, 20, 30), ny(2026, 12, 11, 6, 0), TZ)).toBe(true);
  });

  test("at most 8 reads fit in one day", () => {
    let last: number | null = null;
    let reads = 0;
    for (let t = ny(2026, 12, 10, 0, 0); t < ny(2026, 12, 11, 0, 0); t += MIN) {
      if (powerschoolDue(last, t, TZ)) {
        last = t;
        reads++;
      }
    }
    expect(reads).toBe(8); // 06, 08, …, 20
  });

  test("daylight-saving days still resolve to 06:00 local", () => {
    // 8 March 2026: clocks jump from 02:00 to 03:00 in New York.
    expect(nextPowerschoolSyncAt(null, ny(2026, 3, 8, 1, 30), TZ)).toBe(ny(2026, 3, 8, 6, 0));
    expect(nextPowerschoolSyncAt(null, ny(2026, 3, 7, 23, 0), TZ)).toBe(ny(2026, 3, 8, 6, 0));
    // 1 November 2026: 01:00–02:00 happens twice.
    expect(nextPowerschoolSyncAt(null, ny(2026, 10, 31, 22, 30), TZ)).toBe(ny(2026, 11, 1, 6, 0));
  });
});
