import { describe, expect, test } from "bun:test";
import {
  assignmentHints,
  chipAriaLabel,
  chipText,
  chipUrgent,
  countsSummary,
  dayDiff,
  dayKeyIn,
  formatDue,
  formatLeadHours,
  formatPercent,
  gradeText,
  isHHMM,
  lateBy,
  parseLeadHours,
  relativeFuture,
  relativePast,
  safeHref,
  safeTimeZone,
  scoreLine,
  sourceStateInfo,
  syncLine,
} from "../school";

const NY = "America/New_York";
/** Wed 9 Dec 2026, 10:00 in New York (EST = UTC-5). */
const NOW = Date.UTC(2026, 11, 9, 15, 0, 0);
const MIN = 60_000;
const HOUR = 3_600_000;

describe("school chip", () => {
  test("urgent when anything is overdue or due within 24 h", () => {
    expect(chipUrgent({ dueSoon: 0, overdue: 0 })).toBe(false);
    expect(chipUrgent({ dueSoon: 2, overdue: 0 })).toBe(true);
    expect(chipUrgent({ dueSoon: 0, overdue: 16 })).toBe(true);
  });
  test("text leaves out a zero part", () => {
    expect(chipText({ dueSoon: 2, overdue: 16 })).toBe("School · 2 due · 16 overdue");
    expect(chipText({ dueSoon: 0, overdue: 16 })).toBe("School · 16 overdue");
    expect(chipText({ dueSoon: 3, overdue: 0 })).toBe("School · 3 due");
    expect(chipText({ dueSoon: 0, overdue: 0 })).toBe("School");
  });
  test("accessible label spells the counts out", () => {
    expect(chipAriaLabel({ dueSoon: 2, overdue: 16 })).toBe("School: 2 due within 24 hours, 16 overdue");
    expect(chipAriaLabel({ dueSoon: 0, overdue: 1 })).toBe("School: 1 overdue");
    expect(chipAriaLabel({ dueSoon: 0, overdue: 0 })).toBe("School: nothing due within 24 hours");
  });
  test("bad numbers count as zero", () => {
    const bad = { dueSoon: Number.NaN, overdue: -4 };
    expect(chipUrgent(bad)).toBe(false);
    expect(chipText(bad)).toBe("School");
  });
  test("page summary", () => {
    expect(countsSummary({ todo: 5, dueSoon: 2, dueToday: 2, overdue: 16, courses: 6 })).toBe("5 to do · 2 due today · 16 overdue · 6 courses");
    expect(countsSummary({ todo: 0, dueSoon: 0, dueToday: 0, overdue: 0, courses: 1 })).toBe("0 to do · 1 course");
  });
});

describe("due times in the owner's timezone", () => {
  test("day keys follow the zone, not UTC", () => {
    // 03:30 UTC on the 10th is still the evening of the 9th in New York.
    const late = Date.UTC(2026, 11, 10, 3, 30);
    expect(dayKeyIn(late, NY)).toBe("2026-12-09");
    expect(dayKeyIn(late, "UTC")).toBe("2026-12-10");
    expect(dayDiff(late, NOW, NY)).toBe(0);
    expect(dayDiff(late, NOW, "UTC")).toBe(1);
  });
  test("today / tomorrow / yesterday", () => {
    // Classroom's usual 11:59 PM local deadline = 04:59 UTC the next day.
    expect(formatDue({ dueAt: Date.UTC(2026, 11, 10, 4, 59) }, NY, NOW, "en-US")).toBe("Today, 11:59 PM");
    expect(formatDue({ dueAt: Date.UTC(2026, 11, 10, 13, 0) }, NY, NOW, "en-US")).toBe("Tomorrow, 8:00 AM");
    expect(formatDue({ dueAt: Date.UTC(2026, 11, 8, 20, 0) }, NY, NOW, "en-US")).toBe("Yesterday, 3:00 PM");
  });
  test("weekday within a week, date beyond, year when it differs", () => {
    expect(formatDue({ dueAt: Date.UTC(2026, 11, 11, 20, 0) }, NY, NOW, "en-US")).toBe("Fri, 3:00 PM");
    expect(formatDue({ dueAt: Date.UTC(2026, 11, 18, 4, 59) }, NY, NOW, "en-US")).toBe("Dec 17, 11:59 PM");
    expect(formatDue({ dueAt: Date.UTC(2026, 10, 3, 17, 0) }, NY, NOW, "en-US")).toBe("Nov 3, 12:00 PM");
    expect(formatDue({ dueAt: Date.UTC(2027, 0, 5, 14, 0) }, NY, NOW, "en-US")).toBe("Jan 5, 2027, 9:00 AM");
  });
  test("date-only rows show no time; no due date says so", () => {
    expect(formatDue({ dueAt: Date.UTC(2026, 11, 9, 5, 0), dueDateOnly: true }, NY, NOW, "en-US")).toBe("Today");
    expect(formatDue({ dueAt: Date.UTC(2026, 10, 3, 5, 0), dueDateOnly: true }, NY, NOW, "en-US")).toBe("Nov 3");
    expect(formatDue({ dueAt: null }, NY, NOW, "en-US")).toBe("No due date");
  });
  test("an unknown timezone falls back instead of throwing", () => {
    expect(safeTimeZone("Not/AZone")).toBeUndefined();
    expect(safeTimeZone(NY)).toBe(NY);
    expect(safeTimeZone("")).toBeUndefined();
    expect(() => formatDue({ dueAt: NOW }, "Not/AZone", NOW, "en-US")).not.toThrow();
  });
  test("how late", () => {
    expect(lateBy(NOW + HOUR, NOW)).toBe("");
    expect(lateBy(null, NOW)).toBe("");
    expect(lateBy(NOW - 20 * MIN, NOW)).toBe("20 min late");
    expect(lateBy(NOW - 5 * HOUR, NOW)).toBe("5 h late");
    expect(lateBy(NOW - 26 * HOUR, NOW)).toBe("1 day late");
    expect(lateBy(NOW - 3 * 24 * HOUR, NOW)).toBe("3 days late");
    expect(lateBy(NOW - 36 * 24 * HOUR, NOW)).toBe("5 weeks late");
  });
});

describe("sync status line", () => {
  test("relative past and future", () => {
    expect(relativePast(null, NOW)).toBe("never");
    expect(relativePast(NOW - 20_000, NOW)).toBe("just now");
    expect(relativePast(NOW - 5 * MIN, NOW)).toBe("5 min ago");
    expect(relativePast(NOW - 3 * HOUR, NOW)).toBe("3 h ago");
    expect(relativePast(NOW - 50 * HOUR, NOW)).toBe("2 d ago");
    expect(relativeFuture(NOW + 25 * MIN, NOW)).toBe("in 25 min");
    expect(relativeFuture(NOW + 2 * HOUR, NOW)).toBe("in 2 h");
    expect(relativeFuture(NOW - MIN, NOW)).toBe("any moment");
    expect(relativeFuture(null, NOW)).toBe("");
  });
  test("synced, never synced, failing, syncing", () => {
    const base = { syncing: false, lastSuccessAt: null, lastAttemptAt: null, nextSyncAt: null };
    expect(syncLine({ ...base, lastSuccessAt: NOW - 5 * MIN, nextSyncAt: NOW + 25 * MIN }, NOW)).toBe("Synced 5 min ago · next in 25 min");
    expect(syncLine({ ...base, lastSuccessAt: NOW - 5 * MIN }, NOW)).toBe("Synced 5 min ago");
    expect(syncLine(base, NOW)).toBe("Never synced");
    expect(syncLine({ ...base, lastAttemptAt: NOW - 2 * MIN }, NOW)).toBe("Not synced yet · last try 2 min ago");
    expect(syncLine({ ...base, syncing: true, lastSuccessAt: NOW - HOUR }, NOW)).toBe("Syncing…");
  });
  test("state wording", () => {
    expect(sourceStateInfo("ready")).toEqual({ label: "Connected", tone: "ok" });
    expect(sourceStateInfo("needs_signin")).toEqual({ label: "Sign-in needed", tone: "signal" });
    expect(sourceStateInfo("needs_setup").label).toBe("Not connected");
    expect(sourceStateInfo("error").tone).toBe("fail");
    expect(sourceStateInfo("something_new")).toEqual({ label: "something new", tone: "default" });
  });
});

describe("reminder settings", () => {
  test("lead hours parse: sorted, deduped, tolerant of spacing and an h suffix", () => {
    expect(parseLeadHours("24, 2")).toEqual({ ok: true, value: [24, 2] });
    expect(parseLeadHours(" 2 24  2 ")).toEqual({ ok: true, value: [24, 2] });
    expect(parseLeadHours("48h,24h,1.5")).toEqual({ ok: true, value: [48, 24, 1.5] });
    expect(parseLeadHours("")).toEqual({ ok: true, value: [] });
  });
  test("lead hours reject junk, zero, too large, too many", () => {
    expect(parseLeadHours("24, soon").ok).toBe(false);
    expect(parseLeadHours("0").ok).toBe(false);
    expect(parseLeadHours("-3").ok).toBe(false);
    expect(parseLeadHours("400").ok).toBe(false);
    expect(parseLeadHours("1,2,3,4,5,6,7").ok).toBe(false);
    expect(parseLeadHours("1,2,3,4,5,6").ok).toBe(true);
  });
  test("lead hours format round-trips", () => {
    expect(formatLeadHours([24, 2])).toBe("24, 2");
    expect(formatLeadHours([])).toBe("");
    expect(formatLeadHours(null)).toBe("");
    const p = parseLeadHours(formatLeadHours([24, 2]));
    expect(p.ok && p.value).toEqual([24, 2]);
  });
  test("digest time is HH:MM", () => {
    expect(isHHMM("15:30")).toBe(true);
    expect(isHHMM("07:05")).toBe(true);
    expect(isHHMM("7:05")).toBe(false);
    expect(isHHMM("24:00")).toBe(false);
    expect(isHHMM("15:60")).toBe(false);
  });
});

describe("rows", () => {
  test("percent and score lines", () => {
    expect(formatPercent(93)).toBe("93%");
    expect(formatPercent(89.46)).toBe("89.5%");
    expect(formatPercent(null)).toBe("");
    expect(gradeText("B+", 88)).toBe("B+ 88%");
    expect(gradeText(null, 91.52)).toBe("91.5%");
    expect(gradeText("A", null)).toBe("A");
    expect(gradeText(null, null)).toBe("—");
    expect(scoreLine({ scoreText: "18/20", percent: 90, letter: "A-" })).toBe("18/20 · 90% · A-");
    // Classroom fallback: points only, percent derived.
    expect(scoreLine({ assignedGrade: 45, maxPoints: 50 })).toBe("45/50 · 90%");
    expect(scoreLine({ assignedGrade: 7 })).toBe("7");
    expect(scoreLine({})).toBe("");
  });
  test("hints", () => {
    expect(assignmentHints({ status: "overdue", missing: true, late: true })).toEqual([
      { text: "Missing", tone: "fail" },
      { text: "Late", tone: "fail" },
    ]);
    expect(assignmentHints({ status: "todo", submissionState: "CREATED" })).toEqual([{ text: "Started", tone: "default" }]);
    expect(assignmentHints({ status: "todo", submissionState: "RECLAIMED_BY_STUDENT" })).toEqual([{ text: "Unsubmitted", tone: "signal" }]);
    expect(assignmentHints({ status: "todo", draftGrade: 8, maxPoints: 10 })).toEqual([{ text: "Draft grade 8/10", tone: "default" }]);
    // Finished work only keeps its gradebook flags.
    expect(assignmentHints({ status: "done", submissionState: "CREATED", draftGrade: 8, collected: true, exempt: true })).toEqual([
      { text: "Exempt", tone: "muted" },
      { text: "Collected", tone: "ok" },
    ]);
    expect(assignmentHints({ status: "todo" })).toEqual([]);
  });
  test("only http(s) links become links", () => {
    expect(safeHref("https://classroom.google.com/c/abc/a/def/details")).toBe("https://classroom.google.com/c/abc/a/def/details");
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref(null)).toBeNull();
    expect(safeHref("")).toBeNull();
  });
});
