// The reminder rules of the School module as one pure function: the stored
// state plus "now" in, the messages to send and the dedupe keys to record out.
// No clock, no database, no network — the service (index.ts) supplies the state
// and carries out the plan, tests drive it with a fake clock.
//
// Rules (docs/SCHOOL.md → Reminders):
//   connected  first successful sync of a source: its backlog is marked silently, ONE summary goes out
//   due_soon   one nudge per lead time (default 24 h and 2 h before due), batched per pass
//   overdue    one message when unfinished work crosses its due time, never repeated per assignment
//   digest     weekdays at the digest time (catch-up later the same day), skipped when empty
//   grade      PowerSchool term grade changed / new score posted
//   trouble    a source needs the owner (token revoked, portal session expired): one notice per episode
// Quiet hours hold everything: nothing is emitted or recorded while quiet, so the
// next pass after quiet hours re-derives what is still true (a 2 h nudge whose
// due time passed in the meantime becomes the overdue notice instead).
import type { SchoolSource } from "@jarvis/shared";
import { dayKey, localMinutes, parseHHMM } from "../pulse/quiet";
import { addLocalDays, DAY_MS, endOfLocalWeek, fmtDue, fmtSpan, HOUR_MS, localWeekday } from "./time";

export type ReminderKind = "connected" | "due_soon" | "overdue" | "digest" | "grade" | "trouble" | "seed" | "skipped";

export interface ReminderAssignment {
  id: string;
  courseId: string;
  courseName: string;
  title: string;
  dueAt: number | null;
  link: string | null;
  status: "todo" | "overdue" | "done";
}

export interface ReminderGradeChange {
  /** school_grades row id. */
  id: number;
  courseName: string;
  term: string;
  oldLetter: string | null;
  oldPercent: number | null;
  newLetter: string | null;
  newPercent: number | null;
  at: number;
}

export interface ReminderNewScore {
  id: string;
  courseName: string;
  title: string;
  scoreText: string | null;
  percent: number | null;
  letter: string | null;
  postedAt: number;
}

export interface ReminderSource {
  /** Has synced successfully at least once. */
  synced: boolean;
  /** First-sync summary delivered (or silently applied). */
  seeded: boolean;
  courses: number;
  /** A failure only the owner can fix, since when, and its actionable text. */
  trouble: { code: string; since: number; message: string } | null;
}

export interface ReminderState {
  now: number;
  tz: string;
  enabled: boolean;
  /** Inside quiet hours / snooze. */
  quiet: boolean;
  tag: string;
  leadHours: number[];
  /** "HH:MM" local. */
  digestTime: string;
  classroom: ReminderSource;
  powerschool: ReminderSource;
  /** Live Classroom assignments. */
  assignments: ReminderAssignment[];
  /** PowerSchool grade changes not older than a few days (the engine filters on keys). */
  gradeChanges: ReminderGradeChange[];
  newScores: ReminderNewScore[];
  /** PowerSchool rows currently flagged missing (for the connected summary). */
  powerschoolMissing: number;
  /** Dedupe keys already recorded. */
  sent: ReadonlySet<string>;
  /** When the previous digest was recorded (sent or skipped); null = never. */
  lastDigestAt: number | null;
}

export interface KeyMark {
  key: string;
  kind: ReminderKind;
}

export interface ReminderMessage {
  kind: Exclude<ReminderKind, "seed" | "skipped">;
  /** Plain text, first line is the tag. */
  text: string;
  /** Recorded once the message is delivered. */
  keys: KeyMark[];
  /** Sources whose first-sync seeding completes with this message. */
  seeds: SchoolSource[];
}

export interface ReminderPlan {
  messages: ReminderMessage[];
  /** Recorded without sending anything (an empty digest day, stale grade notes). */
  silent: KeyMark[];
}

export const keys = {
  due: (lead: number, a: Pick<ReminderAssignment, "id" | "dueAt">) => `due:${lead}h:${a.id}:${a.dueAt}`,
  overdue: (a: Pick<ReminderAssignment, "id" | "dueAt">) => `overdue:${a.id}:${a.dueAt}`,
  digest: (day: string) => `digest:${day}`,
  grade: (id: number) => `grade:${id}`,
  score: (s: Pick<ReminderNewScore, "id" | "postedAt">) => `score:${s.id}:${s.postedAt}`,
  trouble: (source: SchoolSource, t: { code: string; since: number }) => `trouble:${source}:${t.code}:${t.since}`,
  connected: (source: SchoolSource) => `connected:${source}`,
};

/** Grade notes older than this are recorded as skipped instead of sent late. */
export const GRADE_NOTE_MAX_AGE_MS = 3 * DAY_MS;
const MAX_LINES = 12;
const SOURCE_LABEL: Record<SchoolSource, string> = { classroom: "Google Classroom", powerschool: "PowerSchool" };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const byDue = (a: ReminderAssignment, b: ReminderAssignment) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) || a.title.localeCompare(b.title);
/** Keep titles on one line and free of characters the plain-text channel filter would eat. */
const clean = (s: string, max = 90) => {
  const t = s.replace(/\s+/g, " ").replace(/[*_`~]/g, "").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

export function gradeText(letter: string | null, percent: number | null): string {
  const pct = percent === null ? "" : `${Math.round(percent * 10) / 10}%`;
  return [letter ?? "", pct].filter(Boolean).join(" ") || "no grade";
}

function itemLine(a: ReminderAssignment, when: string): string[] {
  const out = [`• ${clean(a.courseName, 40)}: ${clean(a.title)} — ${when}`];
  if (a.link) out.push(`  ${a.link}`);
  return out;
}

function capped<T>(items: T[], render: (x: T) => string[], max = MAX_LINES): string[] {
  const out: string[] = [];
  for (const x of items.slice(0, max)) out.push(...render(x));
  if (items.length > max) out.push(`…and ${items.length - max} more on the School page.`);
  return out;
}

/** Lead times whose moment has passed for a still-open assignment and that were not announced yet. */
function crossedLeads(a: ReminderAssignment, s: ReminderState): number[] {
  if (a.status !== "todo" || a.dueAt === null) return [];
  return s.leadHours.filter((lead) => s.now >= a.dueAt! - lead * HOUR_MS && !s.sent.has(keys.due(lead, a)));
}

function overdueByCourse(items: ReminderAssignment[]): { name: string; items: ReminderAssignment[] }[] {
  const groups = new Map<string, { name: string; items: ReminderAssignment[] }>();
  for (const a of items) {
    let g = groups.get(a.courseId);
    if (!g) groups.set(a.courseId, (g = { name: a.courseName, items: [] }));
    g.items.push(a);
  }
  const out = [...groups.values()];
  for (const g of out) g.items.sort(byDue);
  out.sort((a, b) => (a.items[0]?.dueAt ?? Infinity) - (b.items[0]?.dueAt ?? Infinity));
  return out;
}

function gradeLines(s: ReminderState, changes: ReminderGradeChange[], scores: ReminderNewScore[]): string[] {
  const out: string[] = [];
  for (const g of changes.slice(0, MAX_LINES)) {
    const was = g.oldLetter === null && g.oldPercent === null ? "new" : gradeText(g.oldLetter, g.oldPercent);
    out.push(`• ${clean(g.courseName, 40)} ${g.term}: ${was} -> ${gradeText(g.newLetter, g.newPercent)}`);
  }
  for (const n of scores.slice(0, MAX_LINES)) {
    const extra = [n.percent !== null ? `${Math.round(n.percent)}%` : "", n.letter ?? ""].filter(Boolean).join(" ");
    out.push(`• New score in ${clean(n.courseName, 40)}: ${clean(n.title, 60)} ${n.scoreText ?? ""}${extra ? ` (${extra})` : ""}`.trimEnd());
  }
  const more = Math.max(0, changes.length - MAX_LINES) + Math.max(0, scores.length - MAX_LINES);
  if (more) out.push(`…and ${more} more on the School page.`);
  return out;
}

/** Is a digest due right now? Weekdays, at or after the digest time, once per local day. */
export function digestDue(s: Pick<ReminderState, "now" | "tz" | "digestTime" | "sent">): boolean {
  const wd = localWeekday(s.now, s.tz);
  if (wd === 0 || wd === 6) return false;
  const at = parseHHMM(s.digestTime);
  if (at === null || localMinutes(s.now, s.tz) < at) return false;
  return !s.sent.has(keys.digest(dayKey(s.now, s.tz)));
}

/**
 * Decide what to send. Quiet hours: nothing at all. Reminders switched off:
 * the same plan is computed and returned (the service records its keys without
 * sending, so switching reminders back on never floods).
 */
export function planReminders(s: ReminderState): ReminderPlan {
  const plan: ReminderPlan = { messages: [], silent: [] };
  if (s.quiet) return plan;
  const head = (title: string) => [s.tag, title];
  const open = s.assignments.filter((a) => a.status === "todo");
  const overdue = s.assignments.filter((a) => a.status === "overdue");

  // --- connection trouble: one notice per episode -------------------------
  for (const source of ["classroom", "powerschool"] as const) {
    const src = s[source];
    if (!src.trouble || !src.synced) continue;
    const key = keys.trouble(source, src.trouble);
    if (s.sent.has(key)) continue;
    plan.messages.push({
      kind: "trouble",
      text: [...head(`${SOURCE_LABEL[source]} needs you`), src.trouble.message, "Reminders from it are paused until this is fixed."].join("\n"),
      keys: [{ key, kind: "trouble" }],
      seeds: [],
    });
  }

  // --- first sync: mark the backlog silently, send ONE summary ------------
  let classroomReady = s.classroom.synced && s.classroom.seeded;
  if (s.classroom.synced && !s.classroom.seeded) {
    const marks: KeyMark[] = [{ key: keys.connected("classroom"), kind: "connected" }];
    for (const a of overdue) marks.push({ key: keys.overdue(a), kind: "seed" });
    for (const a of open) for (const lead of crossedLeads(a, s)) marks.push({ key: keys.due(lead, a), kind: "seed" });
    // Connecting after today's digest time: the summary stands in for it (no digest a minute later).
    if (digestDue(s)) marks.push({ key: keys.digest(dayKey(s.now, s.tz)), kind: "seed" });
    const courses = new Set(s.assignments.filter((a) => a.status !== "done").map((a) => a.courseId)).size;
    const lines = [
      ...head("Google Classroom"),
      `Connected. ${open.length} to do, ${overdue.length} overdue across ${plural(Math.max(courses, s.classroom.courses), "course")}.`,
    ];
    const next = open.filter((a) => a.dueAt !== null).sort(byDue).slice(0, 3);
    if (next.length) {
      lines.push("Next up:");
      for (const a of next) lines.push(...itemLine(a, `due ${fmtDue(a.dueAt!, s.now, s.tz)}`));
    }
    if (overdue.length) lines.push("The overdue list is on the School page. From here on I only message you about new deadlines and newly overdue work.");
    plan.messages.push({ kind: "connected", text: lines.join("\n"), keys: marks, seeds: ["classroom"] });
    classroomReady = false; // nothing else about Classroom in the same pass
  }
  let powerschoolReady = s.powerschool.synced && s.powerschool.seeded;
  if (s.powerschool.synced && !s.powerschool.seeded) {
    const missing = s.powerschoolMissing ? ` ${plural(s.powerschoolMissing, "assignment")} flagged missing there.` : "";
    plan.messages.push({
      kind: "connected",
      text: [...head("PowerSchool"), `Connected. Watching grades for ${plural(s.powerschool.courses, "class", "classes")}.${missing}`, "I will message you when a grade changes."].join("\n"),
      keys: [{ key: keys.connected("powerschool"), kind: "connected" }],
      seeds: ["powerschool"],
    });
    powerschoolReady = false;
  }

  // --- what is new since the last pass ------------------------------------
  const newlyOverdue = classroomReady ? overdue.filter((a) => !s.sent.has(keys.overdue(a))).sort(byDue) : [];
  const dueSoon = classroomReady
    ? open
        .map((a) => ({ a, leads: crossedLeads(a, s) }))
        .filter((x) => x.leads.length > 0)
        .sort((x, y) => byDue(x.a, y.a))
    : [];
  const freshChanges: ReminderGradeChange[] = [];
  const freshScores: ReminderNewScore[] = [];
  if (powerschoolReady) {
    for (const g of s.gradeChanges) {
      if (s.sent.has(keys.grade(g.id))) continue;
      if (s.now - g.at > GRADE_NOTE_MAX_AGE_MS) plan.silent.push({ key: keys.grade(g.id), kind: "skipped" });
      else freshChanges.push(g);
    }
    for (const n of s.newScores) {
      if (s.sent.has(keys.score(n))) continue;
      if (s.now - n.postedAt > GRADE_NOTE_MAX_AGE_MS) plan.silent.push({ key: keys.score(n), kind: "skipped" });
      else freshScores.push(n);
    }
  }
  const overdueMarks = (list: ReminderAssignment[]): KeyMark[] => list.map((a) => ({ key: keys.overdue(a), kind: "overdue" as const }));
  const dueMarks = (list: { a: ReminderAssignment; leads: number[] }[]): KeyMark[] => list.flatMap((x) => x.leads.map((lead) => ({ key: keys.due(lead, x.a), kind: "due_soon" as const })));
  const gradeMarks = (): KeyMark[] => [...freshChanges.map((g) => ({ key: keys.grade(g.id), kind: "grade" as const })), ...freshScores.map((n) => ({ key: keys.score(n), kind: "grade" as const }))];

  const dueSoonMessage = (list: { a: ReminderAssignment; leads: number[] }[]): ReminderMessage => {
    const lines = [...head(list.length === 1 ? "Due soon" : `Due soon (${list.length})`)];
    lines.push(...capped(list, (x) => itemLine(x.a, `due ${fmtDue(x.a.dueAt!, s.now, s.tz)} (in ${fmtSpan(x.a.dueAt! - s.now)})`)));
    return { kind: "due_soon", text: lines.join("\n"), keys: dueMarks(list), seeds: [] };
  };

  // --- daily digest (folds this pass's nudges into itself) ----------------
  if ((classroomReady || powerschoolReady) && digestDue(s)) {
    const dKey: KeyMark = { key: keys.digest(dayKey(s.now, s.tz)), kind: "digest" };
    const tomorrow = addLocalDays(s.now, 1, s.tz);
    const dayAfter = addLocalDays(s.now, 2, s.tz);
    const weekEnd = Math.max(endOfLocalWeek(s.now, s.tz), dayAfter);
    const dated = classroomReady ? open.filter((a) => a.dueAt !== null).sort(byDue) : [];
    const today = dated.filter((a) => a.dueAt! < tomorrow);
    const tmrw = dated.filter((a) => a.dueAt! >= tomorrow && a.dueAt! < dayAfter);
    const week = dated.filter((a) => a.dueAt! >= dayAfter && a.dueAt! < weekEnd);
    const allOverdue = classroomReady ? overdue : [];
    const since = s.lastDigestAt ?? s.now - 7 * DAY_MS;
    const changes = powerschoolReady ? s.gradeChanges.filter((g) => g.at > since) : [];
    const scores = powerschoolReady ? s.newScores.filter((n) => n.postedAt > since) : [];

    if (!today.length && !tmrw.length && !week.length && !allOverdue.length && !changes.length && !scores.length) {
      plan.silent.push(dKey); // nothing to say today
    } else {
      const lines = head("Daily digest");
      const section = (title: string, items: ReminderAssignment[]) => {
        if (!items.length) return;
        lines.push("", `${title} (${items.length})`, ...capped(items, (a) => itemLine(a, fmtDue(a.dueAt!, s.now, s.tz)), 8));
      };
      section("Due today", today);
      section("Due tomorrow", tmrw);
      section("Rest of this week", week);
      if (allOverdue.length) {
        lines.push("", `Overdue (${allOverdue.length})`);
        for (const g of overdueByCourse(allOverdue)) {
          lines.push(`${clean(g.name, 40)} (${g.items.length})`);
          lines.push(...capped(g.items, (a) => [`• ${clean(a.title)} — was due ${fmtDue(a.dueAt!, s.now, s.tz)}`, ...(a.link ? [`  ${a.link}`] : [])], 3));
        }
      }
      if (changes.length || scores.length) lines.push("", "Grades since the last digest", ...gradeLines(s, changes, scores));
      // Everything the digest lists is covered by it; a nudge for work it does not list (due after this week) still goes out below.
      const listed = new Set([...today, ...tmrw, ...week].map((a) => a.id));
      const folded = dueSoon.filter((x) => listed.has(x.a.id));
      plan.messages.push({ kind: "digest", text: lines.join("\n"), keys: [dKey, ...overdueMarks(newlyOverdue), ...dueMarks(folded), ...gradeMarks()], seeds: [] });
      const rest = dueSoon.filter((x) => !listed.has(x.a.id));
      if (rest.length) plan.messages.push(dueSoonMessage(rest));
      return plan;
    }
  }

  // --- newly overdue: once per assignment, batched ------------------------
  if (newlyOverdue.length) {
    const lines = [...head(newlyOverdue.length === 1 ? "Now overdue" : `Now overdue (${newlyOverdue.length})`)];
    lines.push(...capped(newlyOverdue, (a) => itemLine(a, `was due ${fmtDue(a.dueAt!, s.now, s.tz)}`)));
    // Lead nudges for these can no longer fire; their keys are simply never needed.
    plan.messages.push({ kind: "overdue", text: lines.join("\n"), keys: overdueMarks(newlyOverdue), seeds: [] });
  }

  // --- due soon: one nudge per lead time, batched -------------------------
  if (dueSoon.length) plan.messages.push(dueSoonMessage(dueSoon));

  // --- grade changes ------------------------------------------------------
  if (freshChanges.length || freshScores.length) {
    plan.messages.push({ kind: "grade", text: [...head("Grade update"), ...gradeLines(s, freshChanges, freshScores)].join("\n"), keys: gradeMarks(), seeds: [] });
  }
  return plan;
}
