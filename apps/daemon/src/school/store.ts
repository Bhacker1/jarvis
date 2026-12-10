// School data layer: courses, assignments, term-grade history, reminder dedupe
// keys and per-source sync state. Tables are created by db/client.ts
// ensureSchoolSchema(); everything here is raw SQL over `sqlite` (same style as
// imessage/store.ts). Nothing is ever deleted by a sync: assignments that
// vanish at the source get `removed_at`.
import type { SchoolAssignment, SchoolGradeChange, SchoolSource } from "@jarvis/shared";
import { sqlite } from "../db/client";
import { assignmentStatus } from "./derive";
import type { NormalizedAssignment, SchoolCourse, SchoolSyncData } from "./types";

type Bind = string | number | null;

// ---------------------------------------------------------------------------
// rows
// ---------------------------------------------------------------------------

interface AssignmentRow {
  source: SchoolSource;
  id: string;
  course_id: string;
  course_name: string;
  title: string;
  description: string | null;
  due_at: number | null;
  due_date_only: number;
  link: string | null;
  max_points: number | null;
  work_type: string | null;
  submission_state: string | null;
  late: number;
  missing: number;
  collected: number;
  exempt: number;
  assigned_grade: number | null;
  draft_grade: number | null;
  category: string | null;
  score_text: string | null;
  percent: number | null;
  letter: string | null;
  term: string | null;
  updated_at: number | null;
  score_posted_at: number | null;
  removed_at: number | null;
  first_seen_at: number;
  last_seen_at: number;
}

export interface StoredAssignment extends SchoolAssignment {
  /** When a PowerSchool score first appeared (or changed) after the first sync; null otherwise. */
  scorePostedAt: number | null;
  removedAt: number | null;
}

function toAssignment(r: AssignmentRow, now: number): StoredAssignment {
  const base = {
    source: r.source,
    dueAt: r.due_at,
    submissionState: r.submission_state,
    missing: !!r.missing,
    collected: !!r.collected,
    exempt: !!r.exempt,
    scoreText: r.score_text,
  };
  return {
    id: r.id,
    source: r.source,
    courseId: r.course_id,
    courseName: r.course_name,
    title: r.title,
    description: r.description,
    dueAt: r.due_at,
    ...(r.due_date_only ? { dueDateOnly: true } : {}),
    link: r.link,
    status: assignmentStatus(base, now),
    submissionState: r.submission_state,
    late: !!r.late,
    missing: !!r.missing,
    collected: !!r.collected,
    exempt: !!r.exempt,
    maxPoints: r.max_points,
    assignedGrade: r.assigned_grade,
    draftGrade: r.draft_grade,
    workType: r.work_type,
    category: r.category,
    scoreText: r.score_text,
    percent: r.percent,
    letter: r.letter,
    term: r.term,
    updatedAt: r.updated_at,
    firstSeenAt: r.first_seen_at,
    scorePostedAt: r.score_posted_at,
    removedAt: r.removed_at,
  };
}

export interface StoredCourse extends SchoolCourse {
  source: SchoolSource;
  removedAt: number | null;
}

interface CourseRow {
  source: SchoolSource;
  id: string;
  name: string;
  section: string | null;
  teacher: string | null;
  period: string | null;
  room: string | null;
  link: string | null;
  current_term: string | null;
  absences: number | null;
  tardies: number | null;
  removed_at: number | null;
}

const toCourse = (r: CourseRow): StoredCourse => ({
  source: r.source,
  id: r.id,
  name: r.name,
  section: r.section,
  teacher: r.teacher,
  period: r.period,
  room: r.room,
  link: r.link,
  currentTerm: r.current_term,
  absences: r.absences,
  tardies: r.tardies,
  removedAt: r.removed_at,
});

export interface GradeRow {
  id: number;
  source: SchoolSource;
  courseId: string;
  courseName: string;
  term: string;
  letter: string | null;
  percent: number | null;
  prevLetter: string | null;
  prevPercent: number | null;
  isChange: boolean;
  fetchedAt: number;
}

interface RawGradeRow {
  id: number;
  source: SchoolSource;
  course_id: string;
  course_name: string;
  term: string;
  letter: string | null;
  percent: number | null;
  prev_letter: string | null;
  prev_percent: number | null;
  is_change: number;
  fetched_at: number;
}

const toGrade = (r: RawGradeRow): GradeRow => ({
  id: r.id,
  source: r.source,
  courseId: r.course_id,
  courseName: r.course_name,
  term: r.term,
  letter: r.letter,
  percent: r.percent,
  prevLetter: r.prev_letter,
  prevPercent: r.prev_percent,
  isChange: !!r.is_change,
  fetchedAt: r.fetched_at,
});

export const gradeChangeOf = (g: GradeRow): SchoolGradeChange => ({
  courseName: g.courseName,
  term: g.term,
  oldLetter: g.prevLetter,
  oldPercent: g.prevPercent,
  newLetter: g.letter,
  newPercent: g.percent,
  at: g.fetchedAt,
});

export interface SyncState {
  source: SchoolSource;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  lastErrorCode: string | null;
  lastErrorAt: number | null;
  /** Start of the current run of failures that need the owner (null when healthy). */
  troubleSince: number | null;
  /** When the first successful sync was announced and its backlog silently marked. */
  seededAt: number | null;
  courses: number;
  assignments: number;
}

interface SyncRow {
  source: SchoolSource;
  last_attempt_at: number | null;
  last_success_at: number | null;
  last_error: string | null;
  last_error_code: string | null;
  last_error_at: number | null;
  trouble_since: number | null;
  seeded_at: number | null;
  courses: number;
  assignments: number;
}

// ---------------------------------------------------------------------------
// sync state
// ---------------------------------------------------------------------------

function ensureSyncRow(source: SchoolSource) {
  sqlite.query("INSERT OR IGNORE INTO school_sync_state (source) VALUES (?)").run(source);
}

export function getSyncState(source: SchoolSource): SyncState {
  const r = sqlite.query<SyncRow, [string]>("SELECT * FROM school_sync_state WHERE source = ?").get(source);
  return {
    source,
    lastAttemptAt: r?.last_attempt_at ?? null,
    lastSuccessAt: r?.last_success_at ?? null,
    lastError: r?.last_error ?? null,
    lastErrorCode: r?.last_error_code ?? null,
    lastErrorAt: r?.last_error_at ?? null,
    troubleSince: r?.trouble_since ?? null,
    seededAt: r?.seeded_at ?? null,
    courses: r?.courses ?? 0,
    assignments: r?.assignments ?? 0,
  };
}

export function markSyncAttempt(source: SchoolSource, now: number) {
  ensureSyncRow(source);
  sqlite.query("UPDATE school_sync_state SET last_attempt_at = ? WHERE source = ?").run(now, source);
}

/**
 * Record a failed sync. `needsOwner` failures (revoked token, expired portal
 * session, API switched off) open a "trouble" period that lasts until the next
 * success, so the reminder engine can announce it exactly once.
 */
export function markSyncError(source: SchoolSource, now: number, code: string, message: string, needsOwner: boolean) {
  ensureSyncRow(source);
  const prev = getSyncState(source);
  // A different kind of trouble is a state change: start a new period so it is announced again.
  const troubleSince = needsOwner ? (prev.troubleSince !== null && prev.lastErrorCode === code ? prev.troubleSince : now) : prev.troubleSince;
  sqlite
    .query("UPDATE school_sync_state SET last_error = ?, last_error_code = ?, last_error_at = ?, trouble_since = ? WHERE source = ?")
    .run(message.slice(0, 600), code, now, troubleSince, source);
}

export function markSeeded(source: SchoolSource, now: number) {
  ensureSyncRow(source);
  sqlite.query("UPDATE school_sync_state SET seeded_at = ? WHERE source = ?").run(now, source);
}

// ---------------------------------------------------------------------------
// applying a sync
// ---------------------------------------------------------------------------

export interface SyncDelta {
  courses: number;
  assignments: number;
  added: number;
  removed: number;
  gradeChanges: number;
  newScores: number;
}

const realScore = (s: string | null | undefined): s is string => !!s && /\d/.test(s.split("/")[0] ?? "");
const sameNum = (a: number | null, b: number | null) => (a === null || b === null ? a === b : Math.abs(a - b) < 1e-9);

/**
 * Upsert everything one sync returned, mark what vanished, append grade
 * history and record the success. One transaction. `now` is injected.
 *
 * Grade history rows are written only when a term grade differs from the last
 * stored one. A row counts as a *change* (worth telling the owner) only once
 * the source has been seeded, so the first sync never produces a flood.
 */
export function applySync(source: SchoolSource, data: SchoolSyncData, now: number): SyncDelta {
  ensureSyncRow(source);
  const seeded = getSyncState(source).seededAt !== null;
  const delta: SyncDelta = { courses: data.courses.length, assignments: data.assignments.length, added: 0, removed: 0, gradeChanges: 0, newScores: 0 };

  const tx = sqlite.transaction(() => {
    // --- courses ---------------------------------------------------------
    const upCourse = sqlite.query(
      `INSERT INTO school_courses (source, id, name, section, teacher, period, room, link, current_term, absences, tardies, removed_at, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
       ON CONFLICT(source, id) DO UPDATE SET name = excluded.name, section = excluded.section, teacher = excluded.teacher, period = excluded.period,
         room = excluded.room, link = excluded.link, current_term = excluded.current_term, absences = excluded.absences, tardies = excluded.tardies,
         removed_at = NULL, last_seen_at = excluded.last_seen_at`,
    );
    const liveCourses = new Set<string>();
    for (const c of data.courses) {
      liveCourses.add(c.id);
      upCourse.run(source, c.id, c.name, c.section ?? null, c.teacher ?? null, c.period ?? null, c.room ?? null, c.link ?? null, c.currentTerm ?? null, c.absences ?? null, c.tardies ?? null, now, now);
    }
    // Courses that left the list (archived / dropped): hide them and their work.
    const known = sqlite.query<{ id: string }, [string]>("SELECT id FROM school_courses WHERE source = ? AND removed_at IS NULL").all(source);
    for (const { id } of data.coursesPartial ? [] : known) {
      if (liveCourses.has(id)) continue;
      sqlite.query("UPDATE school_courses SET removed_at = ? WHERE source = ? AND id = ?").run(now, source, id);
      delta.removed += sqlite.query("UPDATE school_assignments SET removed_at = ? WHERE source = ? AND course_id = ? AND removed_at IS NULL").run(now, source, id).changes;
    }

    // --- assignments -----------------------------------------------------
    const existing = new Map<string, { score_text: string | null; removed_at: number | null }>();
    for (const r of sqlite.query<{ id: string; score_text: string | null; removed_at: number | null }, [string]>("SELECT id, score_text, removed_at FROM school_assignments WHERE source = ?").all(source)) {
      existing.set(r.id, r);
    }
    const insert = sqlite.query(
      `INSERT INTO school_assignments (source, id, course_id, course_name, title, description, due_at, due_date_only, link, max_points, work_type, submission_state,
         late, missing, collected, exempt, assigned_grade, draft_grade, category, score_text, percent, letter, term, updated_at, score_posted_at, removed_at, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    );
    const update = sqlite.query(
      `UPDATE school_assignments SET course_id = ?, course_name = ?, title = ?, description = ?, due_at = ?, due_date_only = ?, link = ?, max_points = ?, work_type = ?,
         submission_state = ?, late = ?, missing = ?, collected = ?, exempt = ?, assigned_grade = ?, draft_grade = ?, category = ?, score_text = ?, percent = ?, letter = ?,
         term = ?, updated_at = ?, score_posted_at = COALESCE(?, score_posted_at), removed_at = NULL, last_seen_at = ?
       WHERE source = ? AND id = ?`,
    );
    const seen = new Set<string>();
    for (const a of data.assignments) {
      if (seen.has(a.id)) continue; // a provider bug must not abort the whole sync on the primary key
      seen.add(a.id);
      const prev = existing.get(a.id);
      // A score counts as "posted" when it appears or changes after the first sync.
      const posted = source === "powerschool" && seeded && realScore(a.scoreText) && (!prev || prev.score_text !== a.scoreText) ? now : null;
      if (posted !== null) delta.newScores++;
      const fields: Bind[] = [
        a.courseId,
        a.courseName,
        a.title,
        a.description,
        a.dueAt,
        a.dueDateOnly ? 1 : 0,
        a.link,
        a.maxPoints,
        a.workType,
        a.submissionState,
        a.late ? 1 : 0,
        a.missing ? 1 : 0,
        a.collected ? 1 : 0,
        a.exempt ? 1 : 0,
        a.assignedGrade,
        a.draftGrade,
        a.category,
        a.scoreText,
        a.percent,
        a.letter,
        a.term,
        a.updatedAt,
        posted,
      ];
      if (prev) update.run(...fields, now, source, a.id);
      else {
        insert.run(source, a.id, ...fields, now, now);
        delta.added++;
      }
    }
    // Vanished: only inside slices the provider read completely.
    for (const scope of data.complete) {
      const rows =
        scope.term === undefined || scope.term === null
          ? sqlite.query<{ id: string }, [string, string]>("SELECT id FROM school_assignments WHERE source = ? AND course_id = ? AND removed_at IS NULL").all(source, scope.courseId)
          : sqlite.query<{ id: string }, [string, string, string]>("SELECT id FROM school_assignments WHERE source = ? AND course_id = ? AND term = ? AND removed_at IS NULL").all(source, scope.courseId, scope.term);
      for (const { id } of rows) {
        if (seen.has(id)) continue;
        sqlite.query("UPDATE school_assignments SET removed_at = ? WHERE source = ? AND id = ?").run(now, source, id);
        delta.removed++;
      }
    }

    // --- grade history ---------------------------------------------------
    const latest = sqlite.query<RawGradeRow, [string, string, string]>("SELECT * FROM school_grades WHERE source = ? AND course_id = ? AND term = ? ORDER BY id DESC LIMIT 1");
    const addGrade = sqlite.query(
      "INSERT INTO school_grades (source, course_id, course_name, term, letter, percent, prev_letter, prev_percent, is_change, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const g of data.grades) {
      const prev = latest.get(source, g.courseId, g.term);
      const hasValue = g.letter !== null || g.percent !== null;
      if (prev && prev.letter === g.letter && sameNum(prev.percent, g.percent)) continue;
      if (!prev && !hasValue) continue; // nothing to remember yet
      const isChange = seeded && hasValue ? 1 : 0;
      if (isChange) delta.gradeChanges++;
      addGrade.run(source, g.courseId, g.courseName, g.term, g.letter, g.percent, prev?.letter ?? null, prev?.percent ?? null, isChange, now);
    }

    sqlite
      .query("UPDATE school_sync_state SET last_success_at = ?, last_error = NULL, last_error_code = NULL, last_error_at = NULL, trouble_since = NULL, courses = ?, assignments = ? WHERE source = ?")
      .run(now, data.courses.length, seen.size, source);
  });
  tx();
  return delta;
}

/** Forget one source's data (Disconnect). Reminder dedupe keys are kept so a reconnect does not re-announce old work. */
export function purgeSource(source: SchoolSource) {
  const tx = sqlite.transaction(() => {
    sqlite.query("DELETE FROM school_assignments WHERE source = ?").run(source);
    sqlite.query("DELETE FROM school_courses WHERE source = ?").run(source);
    sqlite.query("DELETE FROM school_grades WHERE source = ?").run(source);
    sqlite.query("DELETE FROM school_sync_state WHERE source = ?").run(source);
  });
  tx();
}

// ---------------------------------------------------------------------------
// reads
// ---------------------------------------------------------------------------

/** Live (not removed) assignments of a source, status derived at `now`. */
export function listAssignments(source: SchoolSource, now: number): StoredAssignment[] {
  return sqlite
    .query<AssignmentRow, [string]>("SELECT * FROM school_assignments WHERE source = ? AND removed_at IS NULL ORDER BY due_at IS NULL, due_at, title")
    .all(source)
    .map((r) => toAssignment(r, now));
}

export function listCourses(source: SchoolSource): StoredCourse[] {
  return sqlite.query<CourseRow, [string]>("SELECT * FROM school_courses WHERE source = ? AND removed_at IS NULL ORDER BY name COLLATE NOCASE").all(source).map(toCourse);
}

/** Newest stored grade per (course, term). */
export function latestGrades(source: SchoolSource): GradeRow[] {
  return sqlite
    .query<RawGradeRow, [string, string]>(
      `SELECT g.* FROM school_grades g
       JOIN (SELECT course_id, term, MAX(id) AS id FROM school_grades WHERE source = ? GROUP BY course_id, term) m ON m.id = g.id
       WHERE g.source = ? ORDER BY g.course_name COLLATE NOCASE, g.term`,
    )
    .all(source, source)
    .map(toGrade);
}

/** Every stored grade row of a source, oldest first (the grades view keeps the newest per term, in first-seen order). */
export function gradeHistory(source: SchoolSource): GradeRow[] {
  return sqlite.query<RawGradeRow, [string]>("SELECT * FROM school_grades WHERE source = ? ORDER BY id").all(source).map(toGrade);
}

/** Grade changes observed after `since` (exclusive), oldest first. */
export function gradeChangesSince(source: SchoolSource, since: number): GradeRow[] {
  return sqlite
    .query<RawGradeRow, [string, number]>("SELECT * FROM school_grades WHERE source = ? AND is_change = 1 AND fetched_at > ? ORDER BY id")
    .all(source, since)
    .map(toGrade);
}

// ---------------------------------------------------------------------------
// reminder dedupe
// ---------------------------------------------------------------------------

/** Every dedupe key recorded after `since` (keys are small; a school year is a few thousand rows). */
export function notificationKeys(since = 0): Set<string> {
  return new Set(sqlite.query<{ dedupe_key: string }, [number]>("SELECT dedupe_key FROM school_notifications WHERE sent_at >= ?").all(since).map((r) => r.dedupe_key));
}

/** Record keys as handled. `delivered` false = deliberately not sent (seeding, reminders switched off). */
export function markNotified(keys: { key: string; kind: string }[], now: number, delivered: boolean) {
  if (!keys.length) return;
  const q = sqlite.query("INSERT OR IGNORE INTO school_notifications (dedupe_key, kind, sent_at, delivered) VALUES (?, ?, ?, ?)");
  const tx = sqlite.transaction(() => {
    for (const k of keys) q.run(k.key, k.kind, now, delivered ? 1 : 0);
  });
  tx();
}

/** When a message of `kind` was last really delivered (null = never). */
export function lastDeliveredAt(kind?: string): number | null {
  const r = kind
    ? sqlite.query<{ at: number | null }, [string]>("SELECT MAX(sent_at) AS at FROM school_notifications WHERE delivered = 1 AND kind = ?").get(kind)
    : sqlite.query<{ at: number | null }, []>("SELECT MAX(sent_at) AS at FROM school_notifications WHERE delivered = 1").get();
  return r?.at ?? null;
}

/** When a `kind` key was last recorded at all, delivered or not (the digest uses this as "since last digest"). */
export function lastRecordedAt(kind: string): number | null {
  return sqlite.query<{ at: number | null }, [string]>("SELECT MAX(sent_at) AS at FROM school_notifications WHERE kind = ?").get(kind)?.at ?? null;
}

export function pruneNotifications(olderThan: number): number {
  return sqlite.query("DELETE FROM school_notifications WHERE sent_at < ?").run(olderThan).changes;
}

/** Test hook: empty every school table. */
export function resetSchoolStoreForTests() {
  sqlite.exec("DELETE FROM school_assignments; DELETE FROM school_courses; DELETE FROM school_grades; DELETE FROM school_notifications; DELETE FROM school_sync_state;");
}

export type { NormalizedAssignment };
