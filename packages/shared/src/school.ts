import { z } from "zod";

// Wire shapes for the School module (`/api/school/*`, docs/SCHOOL.md): Google
// Classroom coursework + PowerSchool grades, normalised by the daemon.

export const SchoolSource = z.enum(["classroom", "powerschool"]);
export type SchoolSource = z.infer<typeof SchoolSource>;

/** How Google Classroom is read: the Classroom API (OAuth) or the owner's To-do pages in JARVIS's own browser. */
export const SchoolClassroomMode = z.enum(["api", "browser"]);
export type SchoolClassroomMode = z.infer<typeof SchoolClassroomMode>;

/**
 * Derived at read time. Classroom: done = turned in or returned; overdue = not
 * done and past due, or on Classroom's Missing list; todo = everything else. PowerSchool score rows: overdue =
 * flagged missing; done = scored, collected or exempt; todo = not graded yet.
 */
export const SchoolAssignmentStatus = z.enum(["todo", "overdue", "done"]);
export type SchoolAssignmentStatus = z.infer<typeof SchoolAssignmentStatus>;

export const SchoolAssignment = z.object({
  id: z.string(),
  source: SchoolSource,
  courseId: z.string(),
  courseName: z.string(),
  title: z.string(),
  description: z.string().nullable().optional(),
  /** Epoch ms; null = no due date. */
  dueAt: z.number().nullable(),
  /** The source only gave a calendar day (PowerSchool); show the date without a time. */
  dueDateOnly: z.boolean().optional(),
  /** Opens the assignment (Classroom alternateLink). */
  link: z.string().nullable(),
  status: SchoolAssignmentStatus,
  /** Classroom: NEW | CREATED | TURNED_IN | RETURNED | RECLAIMED_BY_STUDENT. */
  submissionState: z.string().nullable().optional(),
  late: z.boolean().optional(),
  /** PowerSchool gradebook flags. */
  missing: z.boolean().optional(),
  collected: z.boolean().optional(),
  exempt: z.boolean().optional(),
  maxPoints: z.number().nullable().optional(),
  assignedGrade: z.number().nullable().optional(),
  draftGrade: z.number().nullable().optional(),
  workType: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  scoreText: z.string().nullable().optional(),
  percent: z.number().nullable().optional(),
  letter: z.string().nullable().optional(),
  term: z.string().nullable().optional(),
  updatedAt: z.number().nullable().optional(),
  firstSeenAt: z.number(),
});
export type SchoolAssignment = z.infer<typeof SchoolAssignment>;

/** ready | needs_setup (never connected) | needs_signin (was connected; the owner must act) | error (transient) | unavailable. */
export const SchoolSourceState = z.enum(["ready", "needs_setup", "needs_signin", "error", "unavailable"]);
export type SchoolSourceState = z.infer<typeof SchoolSourceState>;

export const SchoolSourceStatus = z.object({
  id: SchoolSource,
  label: z.string(),
  state: SchoolSourceState,
  /** One actionable sentence: what is wrong and what to do. */
  detail: z.string(),
  /** Exact remaining setup steps, in order (empty when ready). */
  missing: z.array(z.string()),
  /** Connected account (Classroom) or portal address (PowerSchool). */
  account: z.string().nullable(),
  syncing: z.boolean(),
  lastSuccessAt: z.number().nullable(),
  lastAttemptAt: z.number().nullable(),
  lastError: z.string().nullable(),
  /** When the poller will try next (null = not scheduled). */
  nextSyncAt: z.number().nullable(),
  /** PowerSchool, and Classroom in browser mode: a visible sign-in window is open on the Mac. */
  signinInProgress: z.boolean().optional(),
  /** Classroom only: read through the API or through JARVIS's browser. */
  mode: SchoolClassroomMode.optional(),
  /** Last sync numbers, for the status line. */
  courses: z.number(),
  assignments: z.number(),
});
export type SchoolSourceStatus = z.infer<typeof SchoolSourceStatus>;

export const SchoolReminderSettings = z.object({
  enabled: z.boolean(),
  /** "HH:MM" local, weekdays. */
  digestTime: z.string(),
  /** Hours before the due time at which to nudge, e.g. [24, 2]. */
  leadHours: z.array(z.number()),
  /** First line of every school message. */
  tag: z.string(),
});
export type SchoolReminderSettings = z.infer<typeof SchoolReminderSettings>;

export const SchoolCounts = z.object({
  /** Not done, not overdue (includes no due date). */
  todo: z.number(),
  /** Not done and due within the next 24 h. */
  dueSoon: z.number(),
  dueToday: z.number(),
  overdue: z.number(),
  courses: z.number(),
});
export type SchoolCounts = z.infer<typeof SchoolCounts>;

export const SchoolStatus = z.object({
  /** At least one source has synced successfully at some point. */
  connected: z.boolean(),
  classroom: SchoolSourceStatus,
  powerschool: SchoolSourceStatus,
  counts: SchoolCounts,
  reminders: SchoolReminderSettings.extend({
    /** Where reminders go. */
    channel: z.string(),
    /** False when that channel cannot deliver right now (not paired / not running). */
    channelReady: z.boolean(),
    /** Why it cannot deliver, with the fix (null when ready). */
    channelDetail: z.string().nullable(),
    lastSentAt: z.number().nullable(),
    /** Why the last delivery failed (null when fine). */
    lastError: z.string().nullable(),
  }),
  powerschoolSettings: z.object({
    url: z.string(),
    /** Opt-in: on an expired session, press the portal's own SSO button and let the identity provider's existing session sign in again. */
    autoRenewSession: z.boolean(),
    /** Save fetched portal HTML under the data dir for parser tuning. */
    debugCapture: z.boolean(),
  }),
  /** Which quarter is highlighted; earlier work is left out of due/overdue views. */
  term: z.object({
    quarter: z.string(),
    start: z.string().nullable(),
    current: z.object({ label: z.string(), start: z.string(), end: z.string().nullable() }).nullable(),
    known: z.array(z.object({ term: z.string(), begin: z.string(), end: z.string() })),
  }),
  timezone: z.string(),
});
export type SchoolStatus = z.infer<typeof SchoolStatus>;

export const SchoolTermGrade = z.object({
  term: z.string(),
  letter: z.string().nullable(),
  percent: z.number().nullable(),
  /** The term the portal is currently in. */
  current: z.boolean().optional(),
});
export type SchoolTermGrade = z.infer<typeof SchoolTermGrade>;

export const SchoolGradeClass = z.object({
  courseId: z.string(),
  courseName: z.string(),
  teacher: z.string().nullable(),
  period: z.string().nullable(),
  terms: z.array(SchoolTermGrade),
  absences: z.number().nullable(),
  tardies: z.number().nullable(),
  /** Newest first. */
  recentScores: z.array(SchoolAssignment),
  missing: z.number(),
});
export type SchoolGradeClass = z.infer<typeof SchoolGradeClass>;

export const SchoolGradeChange = z.object({
  courseName: z.string(),
  term: z.string(),
  oldLetter: z.string().nullable(),
  oldPercent: z.number().nullable(),
  newLetter: z.string().nullable(),
  newPercent: z.number().nullable(),
  at: z.number(),
});
export type SchoolGradeChange = z.infer<typeof SchoolGradeChange>;

export const SchoolGrades = z.object({
  /** powerschool = official grades; classroom = fallback built from returned Classroom work; none = nothing yet. */
  source: z.enum(["powerschool", "classroom", "none"]),
  /** Says which source this is and why (shown above the cards). */
  note: z.string(),
  classes: z.array(SchoolGradeClass),
  recentChanges: z.array(SchoolGradeChange),
});
export type SchoolGrades = z.infer<typeof SchoolGrades>;

export const SchoolOverdueGroup = z.object({
  courseId: z.string(),
  courseName: z.string(),
  /** Oldest first. */
  items: z.array(SchoolAssignment),
});
export type SchoolOverdueGroup = z.infer<typeof SchoolOverdueGroup>;

export const SchoolOverview = z.object({
  generatedAt: z.number(),
  status: SchoolStatus,
  todo: z.object({
    today: z.array(SchoolAssignment),
    tomorrow: z.array(SchoolAssignment),
    /** After tomorrow, through Sunday. */
    week: z.array(SchoolAssignment),
    later: z.array(SchoolAssignment),
    noDue: z.array(SchoolAssignment),
  }),
  overdue: z.object({ total: z.number(), courses: z.array(SchoolOverdueGroup) }),
  grades: SchoolGrades,
});
export type SchoolOverview = z.infer<typeof SchoolOverview>;

export const SchoolAssignmentList = z.object({
  /** Matches before `limit` was applied. */
  total: z.number(),
  assignments: z.array(SchoolAssignment),
});
export type SchoolAssignmentList = z.infer<typeof SchoolAssignmentList>;

export const SchoolSyncResult = z.object({
  ok: z.boolean(),
  /** Per source: what happened ("synced 6 courses, 41 assignments" / "skipped: not connected" / the error). */
  classroom: z.string(),
  powerschool: z.string(),
  status: SchoolStatus,
});
export type SchoolSyncResult = z.infer<typeof SchoolSyncResult>;

/** PUT /api/school/settings body (every field optional). */
export const SchoolSettingsUpdate = z.object({
  reminders: z
    .object({
      enabled: z.boolean().optional(),
      digestTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "HH:MM").optional(),
      leadHours: z.array(z.number().positive().max(336)).max(6).optional(),
      tag: z.string().trim().min(1).max(40).optional(),
    })
    .optional(),
  powerschool: z
    .object({
      url: z.string().trim().max(200).optional(),
      autoRenewSession: z.boolean().optional(),
      debugCapture: z.boolean().optional(),
    })
    .optional(),
  classroom: z
    .object({
      /** api = Classroom API (OAuth); browser = read the To-do pages in JARVIS's browser. */
      mode: SchoolClassroomMode.optional(),
    })
    .optional(),
  term: z
    .object({
      quarter: z.enum(["auto", "Q1", "Q2", "Q3", "Q4"]).optional(),
      start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD").nullable().optional(),
    })
    .optional(),
});
export type SchoolSettingsUpdate = z.infer<typeof SchoolSettingsUpdate>;

/** POST /api/school/powerschool/signin and /api/school/classroom/browser-signin (202: the window opens on the Mac; watch the source's status). */
export const SchoolSigninResult = z.object({
  started: z.boolean(),
  message: z.string(),
  status: SchoolStatus,
});
export type SchoolSigninResult = z.infer<typeof SchoolSigninResult>;

/** POST /api/school/classroom/connect: where to send the browser (must be opened on the Mac itself). */
export const SchoolConnectResult = z.object({
  /** Relative URL that starts Google sign-in for the school account, or null when setup is incomplete. */
  url: z.string().nullable(),
  /** What is missing when `url` is null. */
  message: z.string(),
});
export type SchoolConnectResult = z.infer<typeof SchoolConnectResult>;

/** WS global kind fired after every sync and status change; clients refetch. */
export const SCHOOL_GLOBAL_KIND = "school";
