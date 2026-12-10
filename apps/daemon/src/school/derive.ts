// Pure derivations over stored school rows: assignment status, the to-do
// buckets of the School page, overdue groups and the indicator counts. No I/O;
// `now` and the timezone are always passed in.
import type { SchoolAssignment, SchoolAssignmentStatus, SchoolCounts, SchoolOverdueGroup, SchoolSource } from "@jarvis/shared";
import { addLocalDays, DAY_MS, endOfLocalWeek } from "./time";

const DONE_STATES = new Set(["TURNED_IN", "RETURNED"]);

export interface StatusInput {
  source: SchoolSource;
  dueAt: number | null;
  submissionState?: string | null;
  missing?: boolean;
  collected?: boolean;
  exempt?: boolean;
  scoreText?: string | null;
}

/**
 * Classroom: done = turned in or returned; overdue = not done and past due, or
 * on Classroom's own Missing list (browser mode); todo = not done with a
 * future (or no) due date.
 * PowerSchool score rows are not to-dos: overdue = flagged missing; done =
 * scored, collected or exempt; todo = not graded yet.
 */
export function assignmentStatus(a: StatusInput, now: number): SchoolAssignmentStatus {
  if (a.source === "powerschool") {
    if (a.missing) return "overdue";
    return a.scoreText || a.collected || a.exempt ? "done" : "todo";
  }
  if (a.submissionState && DONE_STATES.has(a.submissionState)) return "done";
  if (a.missing) return "overdue";
  return a.dueAt !== null && a.dueAt < now ? "overdue" : "todo";
}

const byDue = (a: SchoolAssignment, b: SchoolAssignment) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) || a.title.localeCompare(b.title);

export interface TodoBuckets {
  today: SchoolAssignment[];
  tomorrow: SchoolAssignment[];
  week: SchoolAssignment[];
  later: SchoolAssignment[];
  noDue: SchoolAssignment[];
}

/** To-do buckets in the owner's local days: today, tomorrow, rest of this week (through Sunday), later, no due date. */
export function todoBuckets(items: SchoolAssignment[], now: number, tz: string): TodoBuckets {
  const tomorrow = addLocalDays(now, 1, tz);
  const dayAfter = addLocalDays(now, 2, tz);
  const weekEnd = Math.max(endOfLocalWeek(now, tz), dayAfter);
  const out: TodoBuckets = { today: [], tomorrow: [], week: [], later: [], noDue: [] };
  for (const a of items) {
    if (a.status !== "todo") continue;
    if (a.dueAt === null) out.noDue.push(a);
    else if (a.dueAt < tomorrow) out.today.push(a);
    else if (a.dueAt < dayAfter) out.tomorrow.push(a);
    else if (a.dueAt < weekEnd) out.week.push(a);
    else out.later.push(a);
  }
  for (const k of ["today", "tomorrow", "week", "later"] as const) out[k].sort(byDue);
  out.noDue.sort((a, b) => a.courseName.localeCompare(b.courseName) || a.title.localeCompare(b.title));
  return out;
}

/** Overdue work grouped by course; oldest first inside a course, courses by their oldest item. */
export function overdueGroups(items: SchoolAssignment[]): { total: number; courses: SchoolOverdueGroup[] } {
  const groups = new Map<string, SchoolOverdueGroup>();
  let total = 0;
  for (const a of items) {
    if (a.status !== "overdue") continue;
    total++;
    let g = groups.get(a.courseId);
    if (!g) groups.set(a.courseId, (g = { courseId: a.courseId, courseName: a.courseName, items: [] }));
    g.items.push(a);
  }
  const courses = [...groups.values()];
  for (const g of courses) g.items.sort(byDue);
  courses.sort((a, b) => (a.items[0]?.dueAt ?? Infinity) - (b.items[0]?.dueAt ?? Infinity) || a.courseName.localeCompare(b.courseName));
  return { total, courses };
}

/** Numbers for the school-mode indicator. `courses` is passed in (courses can exist without open work). */
export function schoolCounts(items: SchoolAssignment[], now: number, tz: string, courses: number): SchoolCounts {
  const dayEnd = addLocalDays(now, 1, tz);
  let todo = 0;
  let dueSoon = 0;
  let dueToday = 0;
  let overdue = 0;
  for (const a of items) {
    if (a.status === "overdue") overdue++;
    else if (a.status === "todo") {
      todo++;
      if (a.dueAt !== null && a.dueAt - now <= DAY_MS) dueSoon++;
      if (a.dueAt !== null && a.dueAt < dayEnd) dueToday++;
    }
  }
  return { todo, dueSoon, dueToday, overdue, courses };
}
