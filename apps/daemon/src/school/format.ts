// Builders for what the School module shows: the overview behind the School
// page, the grades view, and the compact plain-text renderings the agent tools
// return. Pure given their inputs (rows from store.ts, `now`, the timezone).
import type { SchoolAssignment, SchoolAssignmentList, SchoolGradeClass, SchoolGrades, SchoolOverview, SchoolStatus } from "@jarvis/shared";
import { overdueGroups, todoBuckets } from "./derive";
import { gradeText } from "./reminders";
import { gradeChangeOf, type GradeRow, type StoredAssignment, type StoredCourse } from "./store";
import { fmtDue } from "./time";

/** Strip store-only fields so the wire shape is exactly SchoolAssignment. */
export function toWire(a: StoredAssignment): SchoolAssignment {
  const { scorePostedAt: _p, removedAt: _r, ...rest } = a;
  return rest;
}

export interface GradesInput {
  powerschoolCourses: StoredCourse[];
  powerschoolAssignments: StoredAssignment[];
  /** Every grade row of the source, oldest first (page order is the first-seen order). */
  gradeRows: GradeRow[];
  classroomCourses: StoredCourse[];
  classroomAssignments: StoredAssignment[];
  recentChanges: GradeRow[];
  powerschoolConnected: boolean;
}

const RECENT_SCORES = 6;

/** Official PowerSchool grades when there are any; otherwise grades returned in Classroom, clearly labelled. */
export function buildGrades(g: GradesInput): SchoolGrades {
  const recentChanges = [...g.recentChanges].reverse().slice(0, 10).map(gradeChangeOf);

  if (g.powerschoolCourses.length) {
    const classes: SchoolGradeClass[] = g.powerschoolCourses.map((c) => {
      // Latest value per term, in the order the terms first appeared.
      const terms = new Map<string, GradeRow>();
      for (const row of g.gradeRows) if (row.courseId === c.id) terms.set(row.term, row);
      const scores = g.powerschoolAssignments.filter((a) => a.courseId === c.id);
      return {
        courseId: c.id,
        courseName: c.name,
        teacher: c.teacher ?? null,
        period: c.period ?? null,
        terms: [...terms.values()].map((t) => ({ term: t.term, letter: t.letter, percent: t.percent, ...(c.currentTerm === t.term ? { current: true } : {}) })),
        absences: c.absences ?? null,
        tardies: c.tardies ?? null,
        recentScores: [...scores].sort((a, b) => (b.dueAt ?? 0) - (a.dueAt ?? 0)).slice(0, RECENT_SCORES).map(toWire),
        missing: scores.filter((a) => a.missing).length,
      };
    });
    return { source: "powerschool", note: "Official grades from PowerSchool.", classes, recentChanges };
  }

  const returned = g.classroomAssignments.filter((a) => a.assignedGrade !== null && a.assignedGrade !== undefined);
  if (returned.length) {
    const classes: SchoolGradeClass[] = [];
    for (const c of g.classroomCourses) {
      const mine = returned.filter((a) => a.courseId === c.id).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      if (!mine.length) continue;
      classes.push({
        courseId: c.id,
        courseName: c.name,
        teacher: null,
        period: c.section ?? null,
        terms: [],
        absences: null,
        tardies: null,
        recentScores: mine.slice(0, RECENT_SCORES).map((a) => ({
          ...toWire(a),
          scoreText: a.maxPoints ? `${a.assignedGrade}/${a.maxPoints}` : String(a.assignedGrade),
          percent: a.maxPoints ? Math.round((a.assignedGrade! / a.maxPoints) * 1000) / 10 : null,
        })),
        missing: 0,
      });
    }
    return {
      source: "classroom",
      note: g.powerschoolConnected
        ? "PowerSchool has not synced yet, so these are grades returned in Google Classroom, not official term grades."
        : "PowerSchool is not connected, so these are grades returned in Google Classroom, not official term grades.",
      classes,
      recentChanges,
    };
  }
  return { source: "none", note: "No grades yet. Sign in to PowerSchool on this page to see official grades.", classes: [], recentChanges };
}

export function buildOverview(now: number, status: SchoolStatus, classroom: StoredAssignment[], grades: SchoolGrades): SchoolOverview {
  const wire = classroom.map(toWire);
  return { generatedAt: now, status, todo: todoBuckets(wire, now, status.timezone), overdue: overdueGroups(wire), grades };
}

// ---------------------------------------------------------------------------
// assignment filters (REST + agent tool)
// ---------------------------------------------------------------------------

export interface AssignmentFilter {
  /** todo | overdue | done | open (todo + overdue) | all. Default open. */
  status?: string;
  /** Course id, or a case-insensitive part of the course name. */
  course?: string;
  /** Only work due within this many hours from now (overdue work is excluded). */
  dueWithinHours?: number;
  dueAfter?: number;
  dueBefore?: number;
  limit?: number;
}

export function filterAssignments(items: SchoolAssignment[], f: AssignmentFilter, now: number): SchoolAssignmentList {
  const status = f.status ?? "open";
  const course = f.course?.trim().toLowerCase();
  let out = items.filter((a) => {
    if (status === "open" ? a.status === "done" : status !== "all" && a.status !== status) return false;
    if (course && a.courseId !== f.course && !a.courseName.toLowerCase().includes(course)) return false;
    if (f.dueWithinHours !== undefined && (a.dueAt === null || a.dueAt < now || a.dueAt > now + f.dueWithinHours * 3_600_000)) return false;
    if (f.dueAfter !== undefined && (a.dueAt === null || a.dueAt < f.dueAfter)) return false;
    if (f.dueBefore !== undefined && (a.dueAt === null || a.dueAt > f.dueBefore)) return false;
    return true;
  });
  // Done work reads best newest first; everything else by what is due first.
  out = status === "done" ? out.sort((a, b) => (b.dueAt ?? 0) - (a.dueAt ?? 0)) : out.sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity));
  const total = out.length;
  const limit = Math.max(1, Math.min(500, Math.floor(f.limit ?? 100)));
  return { total, assignments: out.slice(0, limit) };
}

// ---------------------------------------------------------------------------
// model-friendly text
// ---------------------------------------------------------------------------

function line(a: SchoolAssignment, now: number, tz: string, withLink = true): string {
  const due = a.dueAt === null ? "no due date" : `${a.status === "overdue" ? "was due" : "due"} ${fmtDue(a.dueAt, now, tz, a.dueDateOnly)}`;
  const flags = [a.late ? "late" : "", a.missing ? "missing" : "", a.status === "done" && a.assignedGrade != null && a.maxPoints ? `${a.assignedGrade}/${a.maxPoints}` : ""].filter(Boolean).join(", ");
  return `- ${a.courseName}: ${a.title} (${due}${flags ? `; ${flags}` : ""})${withLink && a.link ? ` ${a.link}` : ""}`;
}

function sourceLine(label: string, s: SchoolStatus["classroom"], now: number, tz: string): string {
  if (s.state !== "ready") return `${label}: ${s.state.replace("_", " ")} — ${s.detail}${s.missing.length ? ` Steps: ${s.missing.join(" ")}` : ""}`;
  return `${label}: connected${s.account ? ` (${s.account})` : ""}, ${s.lastSuccessAt ? `last synced ${fmtDue(s.lastSuccessAt, now, tz)}` : "not synced yet"}${s.lastError ? `; last error: ${s.lastError}` : ""}`;
}

export function statusText(st: SchoolStatus, now: number): string {
  return [sourceLine("Google Classroom", st.classroom, now, st.timezone), sourceLine("PowerSchool", st.powerschool, now, st.timezone)].join("\n");
}

export function overviewText(o: SchoolOverview): string {
  const tz = o.status.timezone;
  const now = o.generatedAt;
  const c = o.status.counts;
  const out: string[] = [`School: ${c.todo} to do (${c.dueSoon} due within 24 h), ${c.overdue} overdue, ${c.courses} courses.`, statusText(o.status, now)];
  const section = (title: string, items: SchoolAssignment[], max = 10) => {
    if (!items.length) return;
    out.push("", `${title} (${items.length}):`, ...items.slice(0, max).map((a) => line(a, now, tz)));
    if (items.length > max) out.push(`…${items.length - max} more (school_assignments lists them).`);
  };
  section("Due today", o.todo.today);
  section("Due tomorrow", o.todo.tomorrow);
  section("Rest of this week", o.todo.week);
  section("Later", o.todo.later, 5);
  section("No due date", o.todo.noDue, 5);
  if (o.overdue.total) {
    out.push("", `Overdue (${o.overdue.total}), oldest first:`);
    for (const g of o.overdue.courses) {
      out.push(`${g.courseName} (${g.items.length}):`, ...g.items.slice(0, 6).map((a) => line(a, now, tz)));
      if (g.items.length > 6) out.push(`…${g.items.length - 6} more.`);
    }
  }
  if (o.grades.classes.length) out.push("", gradesText(o.grades, now, tz, 0));
  return out.join("\n");
}

export function assignmentsText(list: SchoolAssignmentList, now: number, tz: string): string {
  if (!list.assignments.length) return "No assignments match.";
  const more = list.total > list.assignments.length ? `\n…${list.total - list.assignments.length} more (raise limit or narrow the filter).` : "";
  return `${list.total} assignment${list.total === 1 ? "" : "s"}:\n${list.assignments.map((a) => line(a, now, tz)).join("\n")}${more}`;
}

export function gradesText(g: SchoolGrades, now: number, tz: string, scoresPerClass = 4): string {
  if (!g.classes.length) return g.note;
  const out: string[] = [`Grades (${g.source === "powerschool" ? "PowerSchool, official" : "Google Classroom returned work — NOT official term grades"}):`];
  for (const c of g.classes) {
    const terms = c.terms.map((t) => `${t.term}${t.current ? "*" : ""} ${gradeText(t.letter, t.percent)}`).join(", ");
    out.push(`- ${c.courseName}${c.teacher ? ` (${c.teacher})` : ""}: ${terms || "no term grades"}${c.missing ? `; ${c.missing} missing` : ""}`);
    for (const a of c.recentScores.slice(0, scoresPerClass)) {
      const flags = [a.missing ? "missing" : "", a.late ? "late" : "", a.exempt ? "exempt" : ""].filter(Boolean).join(", ");
      out.push(`    ${a.dueAt ? fmtDue(a.dueAt, now, tz, true) : "—"}: ${a.title} ${a.scoreText ?? "not scored"}${a.percent != null ? ` (${Math.round(a.percent)}%)` : ""}${flags ? ` [${flags}]` : ""}`);
    }
  }
  if (g.classes.some((c) => c.terms.some((t) => t.current))) out.push("* = current term");
  if (g.recentChanges.length) {
    out.push("Recent changes:", ...g.recentChanges.map((ch) => `- ${ch.courseName} ${ch.term}: ${gradeText(ch.oldLetter, ch.oldPercent)} -> ${gradeText(ch.newLetter, ch.newPercent)}`));
  }
  return out.join("\n");
}
