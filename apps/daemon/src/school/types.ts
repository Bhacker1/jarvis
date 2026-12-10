// Internal types of the School module (docs/SCHOOL.md). The wire shapes live in
// @jarvis/shared (school.ts); these are what providers hand to the store.
import type { SchoolSource, SchoolSourceState } from "@jarvis/shared";

export type { SchoolSource };

export interface SchoolCourse {
  id: string;
  name: string;
  section?: string | null;
  teacher?: string | null;
  /** Period / expression, e.g. "1(A)". */
  period?: string | null;
  room?: string | null;
  link?: string | null;
  /** The term the source says is running now (PowerSchool). */
  currentTerm?: string | null;
  absences?: number | null;
  tardies?: number | null;
}

/** One assignment (Classroom coursework + my submission) or one gradebook score row (PowerSchool). */
export interface NormalizedAssignment {
  id: string;
  courseId: string;
  courseName: string;
  title: string;
  /** Capped by the provider. */
  description: string | null;
  /** Epoch ms; null = no due date. */
  dueAt: number | null;
  /** Only a calendar day is known (PowerSchool). */
  dueDateOnly?: boolean;
  link: string | null;
  maxPoints: number | null;
  workType: string | null;
  /** Classroom: NEW | CREATED | TURNED_IN | RETURNED | RECLAIMED_BY_STUDENT. */
  submissionState: string | null;
  late: boolean;
  missing: boolean;
  collected?: boolean;
  exempt?: boolean;
  assignedGrade: number | null;
  draftGrade: number | null;
  category: string | null;
  /** PowerSchool "18/20"; null when not scored. */
  scoreText: string | null;
  percent: number | null;
  letter: string | null;
  term: string | null;
  updatedAt: number | null;
}

export interface NormalizedGrade {
  courseId: string;
  courseName: string;
  term: string;
  letter: string | null;
  percent: number | null;
}

/** Everything one sync produced. */
export interface SchoolSyncData {
  courses: SchoolCourse[];
  assignments: NormalizedAssignment[];
  grades: NormalizedGrade[];
  /**
   * Which slices of `assignments` are complete, so the store can mark what
   * vanished: a stored assignment of a listed course (and term, when given)
   * that is absent from `assignments` was removed at the source. Courses that
   * failed to load are simply not listed, and nothing of theirs is touched.
   */
  complete: { courseId: string; term?: string | null }[];
  /**
   * `courses` lists only what this read happened to see (Classroom browser
   * mode after an incomplete read): known courses absent from it are kept,
   * not marked as gone. Default false: an absent course was archived/dropped.
   */
  coursesPartial?: boolean;
  /** Human notes about partial results ("2 courses could not be read"). */
  warnings: string[];
}

export type SchoolErrorCode =
  | "not_configured"
  | "not_connected"
  | "needs_signin"
  | "api_disabled"
  | "admin_blocked"
  | "insufficient_scopes"
  | "layout"
  | "unavailable"
  | "transient";

/** A sync failure with actionable text. `needsOwner` = retrying will not help until the owner acts. */
export class SchoolSyncError extends Error {
  constructor(
    message: string,
    readonly code: SchoolErrorCode,
    readonly needsOwner: boolean = code !== "transient",
  ) {
    super(message);
    this.name = "SchoolSyncError";
  }
}

export interface ProviderStatus {
  state: SchoolSourceState;
  /** One actionable sentence. */
  detail: string;
  /** Remaining setup steps, in order. */
  missing: string[];
  /** Connected account / portal address. */
  account: string | null;
}

/**
 * A school data source. Providers hold no schedule and no storage: `status()`
 * says whether a sync can run (cheap, no network), `sync()` fetches and
 * normalises everything or throws a SchoolSyncError. Tests swap in fixtures.
 */
export interface SchoolProvider {
  readonly id: SchoolSource;
  readonly label: string;
  status(): ProviderStatus;
  sync(): Promise<SchoolSyncData>;
}
