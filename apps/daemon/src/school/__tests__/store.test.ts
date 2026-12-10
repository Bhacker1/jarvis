// The school store against an in-memory database: upserts, "vanished" marking,
// grade history and change detection, sync state and reminder dedupe keys.
import { beforeEach, describe, expect, test } from "bun:test";
import { client, resetSchool, store } from "./_db";
import type { NormalizedAssignment, SchoolSyncData } from "../types";

const T0 = Date.parse("2026-12-10T15:00:00Z");
const HOUR = 3_600_000;

function work(id: string, over: Partial<NormalizedAssignment> = {}): NormalizedAssignment {
  return {
    id,
    courseId: "c1",
    courseName: "Algebra II",
    title: `Work ${id}`,
    description: null,
    dueAt: T0 + 24 * HOUR,
    link: `https://classroom.google.com/c/c1/a/${id}/details`,
    maxPoints: 10,
    workType: "ASSIGNMENT",
    submissionState: "NEW",
    late: false,
    missing: false,
    assignedGrade: null,
    draftGrade: null,
    category: null,
    scoreText: null,
    percent: null,
    letter: null,
    term: null,
    updatedAt: null,
    ...over,
  };
}

const sync = (over: Partial<SchoolSyncData>): SchoolSyncData => ({ courses: [{ id: "c1", name: "Algebra II" }], assignments: [], grades: [], complete: [], warnings: [], ...over });

beforeEach(() => resetSchool());

describe("applySync: assignments", () => {
  test("inserts, then updates in place and keeps first_seen_at", () => {
    const d1 = store.applySync("classroom", sync({ assignments: [work("a"), work("b")], complete: [{ courseId: "c1" }] }), T0);
    expect(d1).toMatchObject({ courses: 1, assignments: 2, added: 2, removed: 0 });
    const d2 = store.applySync("classroom", sync({ assignments: [work("a", { title: "Renamed", submissionState: "TURNED_IN" }), work("b")], complete: [{ courseId: "c1" }] }), T0 + HOUR);
    expect(d2).toMatchObject({ added: 0, removed: 0 });
    const rows = store.listAssignments("classroom", T0 + HOUR);
    expect(rows.map((r) => [r.id, r.title, r.status, r.firstSeenAt])).toEqual([
      ["a", "Renamed", "done", T0],
      ["b", "Work b", "todo", T0],
    ]);
  });

  test("status is derived at read time from the clock", () => {
    store.applySync("classroom", sync({ assignments: [work("a", { dueAt: T0 + HOUR }), work("n", { dueAt: null }), work("r", { dueAt: T0 - HOUR, submissionState: "RETURNED" }), work("u", { dueAt: T0 - HOUR, submissionState: "RECLAIMED_BY_STUDENT" })] }), T0);
    const at = (now: number) => Object.fromEntries(store.listAssignments("classroom", now).map((r) => [r.id, r.status]));
    expect(at(T0)).toEqual({ a: "todo", n: "todo", r: "done", u: "overdue" });
    expect(at(T0 + 2 * HOUR)).toEqual({ a: "overdue", n: "todo", r: "done", u: "overdue" });
  });

  test("work that vanishes from a completely read course is marked removed, never deleted; it comes back if it reappears", () => {
    store.applySync("classroom", sync({ assignments: [work("a"), work("b")], complete: [{ courseId: "c1" }] }), T0);
    const d = store.applySync("classroom", sync({ assignments: [work("a")], complete: [{ courseId: "c1" }] }), T0 + HOUR);
    expect(d.removed).toBe(1);
    expect(store.listAssignments("classroom", T0 + HOUR).map((r) => r.id)).toEqual(["a"]);
    const kept = client.sqlite.query<{ n: number; removed: number }, []>("SELECT COUNT(*) AS n, SUM(removed_at IS NOT NULL) AS removed FROM school_assignments WHERE source = 'classroom'").get()!;
    expect(kept).toEqual({ n: 2, removed: 1 }); // still in the table, just flagged
    store.applySync("classroom", sync({ assignments: [work("a"), work("b")], complete: [{ courseId: "c1" }] }), T0 + 2 * HOUR);
    const back = store.listAssignments("classroom", T0 + 2 * HOUR);
    expect(back.map((r) => [r.id, r.firstSeenAt])).toEqual([
      ["a", T0],
      ["b", T0], // the same row, un-removed
    ]);
  });

  test("a course that could not be read (not listed as complete) keeps its work", () => {
    store.applySync("classroom", sync({ assignments: [work("a"), work("b")], complete: [{ courseId: "c1" }] }), T0);
    const d = store.applySync("classroom", sync({ assignments: [], complete: [] }), T0 + HOUR);
    expect(d.removed).toBe(0);
    expect(store.listAssignments("classroom", T0 + HOUR)).toHaveLength(2);
  });

  test("a course that leaves the course list hides itself and its work", () => {
    store.applySync("classroom", sync({ courses: [{ id: "c1", name: "Algebra II" }, { id: "c2", name: "Art" }], assignments: [work("a"), work("z", { courseId: "c2", courseName: "Art" })] }), T0);
    const d = store.applySync("classroom", sync({ assignments: [work("a")] }), T0 + HOUR);
    expect(d.removed).toBe(1);
    expect(store.listCourses("classroom").map((c) => c.id)).toEqual(["c1"]);
    expect(store.listAssignments("classroom", T0 + HOUR).map((r) => r.id)).toEqual(["a"]);
  });

  test("PowerSchool slices are complete per course AND term", () => {
    const row = (id: string, term: string) => work(id, { term, dueDateOnly: true, link: null, submissionState: null });
    store.applySync("powerschool", sync({ assignments: [row("q1a", "Q1"), row("q2a", "Q2"), row("q2b", "Q2")], complete: [{ courseId: "c1", term: "Q2" }] }), T0);
    const d = store.applySync("powerschool", sync({ assignments: [row("q2a", "Q2")], complete: [{ courseId: "c1", term: "Q2" }] }), T0 + HOUR);
    expect(d.removed).toBe(1); // q2b; the Q1 row was outside the slice and stays
    expect(store.listAssignments("powerschool", T0 + HOUR).map((r) => r.id).sort()).toEqual(["q1a", "q2a"]);
  });

  test("duplicate ids in one sync do not abort it; the two sources never collide", () => {
    const d = store.applySync("classroom", sync({ assignments: [work("a"), work("a", { title: "dup" })] }), T0);
    expect(d.added).toBe(1);
    store.applySync("powerschool", sync({ assignments: [work("a", { title: "other source" })] }), T0);
    expect(store.listAssignments("classroom", T0)[0]!.title).toBe("Work a");
    expect(store.listAssignments("powerschool", T0)[0]!.title).toBe("other source");
  });
});

describe("applySync: grades", () => {
  const grade = (letter: string | null, percent: number | null, term = "Q2") => ({ courseId: "c1", courseName: "Algebra II", term, letter, percent });

  test("the first sync records grades without calling them changes", () => {
    const d = store.applySync("powerschool", sync({ grades: [grade("C+", 78), grade("B", 84, "Q1"), grade(null, null, "Q3")] }), T0);
    expect(d.gradeChanges).toBe(0);
    expect(store.gradeChangesSince("powerschool", 0)).toEqual([]);
    expect(store.latestGrades("powerschool").map((g) => `${g.term} ${g.letter} ${g.percent}`)).toEqual(["Q1 B 84", "Q2 C+ 78"]); // an empty term is not stored
  });

  test("after seeding, a changed grade is one history row with old and new; an unchanged grade adds nothing", () => {
    store.applySync("powerschool", sync({ grades: [grade("C+", 78)] }), T0);
    store.markSeeded("powerschool", T0);
    expect(store.applySync("powerschool", sync({ grades: [grade("C+", 78)] }), T0 + HOUR).gradeChanges).toBe(0);
    const d = store.applySync("powerschool", sync({ grades: [grade("B-", 81.5)] }), T0 + 2 * HOUR);
    expect(d.gradeChanges).toBe(1);
    const changes = store.gradeChangesSince("powerschool", T0);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ courseName: "Algebra II", term: "Q2", prevLetter: "C+", prevPercent: 78, letter: "B-", percent: 81.5, isChange: true, fetchedAt: T0 + 2 * HOUR });
    expect(store.gradeChangeOf(changes[0]!)).toEqual({ courseName: "Algebra II", term: "Q2", oldLetter: "C+", oldPercent: 78, newLetter: "B-", newPercent: 81.5, at: T0 + 2 * HOUR });
    expect(store.gradeHistory("powerschool").map((g) => g.percent)).toEqual([78, 81.5]);
    expect(store.gradeChangesSince("powerschool", T0 + 2 * HOUR)).toEqual([]); // exclusive
  });

  test("a score that posts after seeding is stamped; before seeding it is not", () => {
    const row = (score: string | null) => work("s1", { scoreText: score, term: "Q2", submissionState: null });
    store.applySync("powerschool", sync({ assignments: [row("8/10"), work("s0", { scoreText: null })] }), T0);
    expect(store.listAssignments("powerschool", T0).every((r) => r.scorePostedAt === null)).toBe(true);
    store.markSeeded("powerschool", T0);
    expect(store.applySync("powerschool", sync({ assignments: [row("8/10"), work("s0", { scoreText: null })] }), T0 + HOUR).newScores).toBe(0);
    const d = store.applySync("powerschool", sync({ assignments: [row("9/10"), work("s0", { scoreText: "5/5" })] }), T0 + 2 * HOUR);
    expect(d.newScores).toBe(2);
    expect(store.listAssignments("powerschool", T0 + 2 * HOUR).map((r) => r.scorePostedAt)).toEqual([T0 + 2 * HOUR, T0 + 2 * HOUR]);
  });
});

describe("sync state", () => {
  test("attempt, success and error are tracked per source", () => {
    expect(store.getSyncState("classroom")).toMatchObject({ lastAttemptAt: null, lastSuccessAt: null, lastError: null, troubleSince: null, seededAt: null });
    store.markSyncAttempt("classroom", T0);
    store.applySync("classroom", sync({ assignments: [work("a")] }), T0 + 1);
    expect(store.getSyncState("classroom")).toMatchObject({ lastAttemptAt: T0, lastSuccessAt: T0 + 1, courses: 1, assignments: 1 });
    expect(store.getSyncState("powerschool").lastSuccessAt).toBeNull();
  });

  test("a failure only the owner can fix opens ONE trouble period until the next success", () => {
    store.applySync("classroom", sync({}), T0);
    store.markSyncError("classroom", T0 + HOUR, "needs_signin", "revoked", true);
    store.markSyncError("classroom", T0 + 2 * HOUR, "needs_signin", "revoked", true);
    expect(store.getSyncState("classroom")).toMatchObject({ troubleSince: T0 + HOUR, lastErrorCode: "needs_signin", lastError: "revoked", lastSuccessAt: T0 });
    // A different kind of trouble is a state change.
    store.markSyncError("classroom", T0 + 3 * HOUR, "api_disabled", "enable it", true);
    expect(store.getSyncState("classroom").troubleSince).toBe(T0 + 3 * HOUR);
    store.applySync("classroom", sync({}), T0 + 4 * HOUR);
    expect(store.getSyncState("classroom")).toMatchObject({ troubleSince: null, lastError: null, lastErrorCode: null });
  });

  test("a transient failure records the error without opening a trouble period", () => {
    store.markSyncError("powerschool", T0, "transient", "portal busy", false);
    expect(store.getSyncState("powerschool")).toMatchObject({ lastError: "portal busy", troubleSince: null });
  });

  test("purging a source forgets its data and state but not the other source", () => {
    store.applySync("classroom", sync({ assignments: [work("a")] }), T0);
    store.applySync("powerschool", sync({ assignments: [work("p")], grades: [{ courseId: "c1", courseName: "Algebra II", term: "Q2", letter: "B", percent: 85 }] }), T0);
    store.markSeeded("classroom", T0);
    store.purgeSource("classroom");
    expect(store.listAssignments("classroom", T0)).toEqual([]);
    expect(store.listCourses("classroom")).toEqual([]);
    expect(store.getSyncState("classroom")).toMatchObject({ lastSuccessAt: null, seededAt: null });
    expect(store.listAssignments("powerschool", T0)).toHaveLength(1);
    expect(store.latestGrades("powerschool")).toHaveLength(1);
  });
});

describe("reminder dedupe keys", () => {
  test("keys are recorded once; delivered and silent marks are told apart", () => {
    store.markNotified([{ key: "overdue:a:1", kind: "overdue" }, { key: "digest:2026-12-10", kind: "digest" }], T0, true);
    store.markNotified([{ key: "overdue:a:1", kind: "overdue" }], T0 + HOUR, true); // ignored
    store.markNotified([{ key: "overdue:b:1", kind: "seed" }], T0 + 2 * HOUR, false);
    expect([...store.notificationKeys()].sort()).toEqual(["digest:2026-12-10", "overdue:a:1", "overdue:b:1"]);
    expect(store.lastDeliveredAt()).toBe(T0);
    expect(store.lastDeliveredAt("digest")).toBe(T0);
    expect(store.lastRecordedAt("seed")).toBe(T0 + 2 * HOUR);
    expect(store.lastRecordedAt("grade")).toBeNull();
    expect(store.pruneNotifications(T0 + HOUR)).toBe(2);
    expect([...store.notificationKeys()]).toEqual(["overdue:b:1"]);
  });
});
