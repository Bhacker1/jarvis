// Google Classroom provider: REST over fetch (no googleapis package), read-only,
// through the School module's own Google account slot (integrations/google.ts).
// Normalisation and error translation are pure and exported for tests; the
// provider takes its fetch and token getter by injection.
import type { NormalizedAssignment, ProviderStatus, SchoolCourse, SchoolProvider, SchoolSyncData } from "./types";
import { SchoolSyncError } from "./types";

export const CLASSROOM_API = "https://classroom.googleapis.com/v1";
/** The owner's Google Cloud project (the OAuth client lives there). */
export const GOOGLE_CLOUD_PROJECT = "1053867905518";
export const DESCRIPTION_CAP = 600;
/** Runaway guard: no list is followed for more than this many pages. */
export const MAX_PAGES = 40;

const CONNECT_HINT = "Open the School page and press Connect Google Classroom";

// ---------------------------------------------------------------------------
// normalisation (pure)
// ---------------------------------------------------------------------------

export interface ClassroomDate {
  year?: number;
  month?: number;
  day?: number;
}
export interface ClassroomTime {
  hours?: number;
  minutes?: number;
  seconds?: number;
}

/**
 * Classroom's dueDate + dueTime are UTC, and zero-valued fields are omitted
 * (a 05:00 UTC deadline arrives as `{ hours: 5 }`, midnight UTC as `{}`).
 * No dueDate = no due date. A date without a time means the end of that UTC day.
 */
export function dueAtFrom(dueDate: ClassroomDate | null | undefined, dueTime: ClassroomTime | null | undefined): number | null {
  if (!dueDate || !dueDate.year || !dueDate.month || !dueDate.day) return null;
  if (!dueTime) return Date.UTC(dueDate.year, dueDate.month - 1, dueDate.day, 23, 59, 0);
  return Date.UTC(dueDate.year, dueDate.month - 1, dueDate.day, dueTime.hours ?? 0, dueTime.minutes ?? 0, dueTime.seconds ?? 0);
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const time = (v: unknown): number | null => {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

export function capDescription(text: unknown): string | null {
  const s = str(text);
  if (!s) return null;
  const flat = s.replace(/\s+/g, " ");
  return flat.length > DESCRIPTION_CAP ? `${flat.slice(0, DESCRIPTION_CAP - 1)}…` : flat;
}

export function normalizeCourse(c: any): SchoolCourse {
  return {
    id: String(c.id),
    name: str(c.name) ?? "Untitled class",
    section: str(c.section),
    room: str(c.room),
    link: str(c.alternateLink),
  };
}

/** One coursework item joined with the student's own submission (absent = nothing started: state NEW). */
export function normalizeCourseWork(course: SchoolCourse, cw: any, sub: any | null | undefined): NormalizedAssignment {
  return {
    id: String(cw.id),
    courseId: course.id,
    courseName: course.name,
    title: str(cw.title) ?? "Untitled assignment",
    description: capDescription(cw.description),
    dueAt: dueAtFrom(cw.dueDate, cw.dueTime),
    link: str(sub?.alternateLink) ?? str(cw.alternateLink),
    maxPoints: num(cw.maxPoints),
    workType: str(cw.workType),
    submissionState: str(sub?.state) ?? "NEW",
    late: sub?.late === true,
    missing: false,
    assignedGrade: num(sub?.assignedGrade),
    draftGrade: num(sub?.draftGrade),
    category: null,
    scoreText: null,
    percent: null,
    letter: null,
    term: null,
    updatedAt: Math.max(time(cw.updateTime) ?? 0, time(sub?.updateTime) ?? 0) || null,
  };
}

// ---------------------------------------------------------------------------
// error translation (pure)
// ---------------------------------------------------------------------------

const INVALID_GRANT =
  `Google no longer accepts the saved sign-in for the school account (invalid_grant: expired or revoked). ` +
  `While the OAuth consent screen is in Testing mode, Google expires refresh tokens after 7 days, and the school account must be added as a test user ` +
  `(Google Cloud console → APIs & Services → OAuth consent screen → Test users); publishing the app stops the weekly expiry. ${CONNECT_HINT} again.`;

const ADMIN_BLOCKED =
  `Your school's Google Workspace admin is blocking this app from reading Classroom. ` +
  `Ask the admin to allow the JARVIS OAuth client for the Classroom API (Admin console → Security → API controls → App access control), ` +
  `or use PowerSchool only. Nothing on your Mac can override this.`;

const INSUFFICIENT_SCOPES =
  `The school Google connection is missing Classroom permissions (insufficient scopes). ` +
  `${CONNECT_HINT} again and leave every checkbox ticked on Google's consent screen.`;

function enableApiText(project: string): string {
  return (
    `Enable the Google Classroom API in Google Cloud project ${project} ` +
    `(console.cloud.google.com → APIs & Services → Library → Google Classroom API → Enable), wait a minute, then press Sync now.`
  );
}

/** Every `reason` Google attached to an error payload (new ErrorInfo details and the legacy errors[] list). */
function errorReasons(body: any): string[] {
  const out: string[] = [];
  const e = body?.error;
  if (e && typeof e === "object") {
    for (const d of Array.isArray(e.details) ? e.details : []) if (typeof d?.reason === "string") out.push(d.reason);
    for (const d of Array.isArray(e.errors) ? e.errors : []) if (typeof d?.reason === "string") out.push(d.reason);
    if (typeof e.status === "string") out.push(e.status);
  }
  return out;
}

/** Turn a failed Classroom API response into an error the owner can act on. */
export function translateClassroomError(status: number, body: any, what = "Classroom request"): SchoolSyncError {
  const e = body?.error;
  const message: string = (e && typeof e === "object" ? e.message : typeof e === "string" ? (body?.error_description ?? e) : "") || "";
  const reasons = errorReasons(body);
  const has = (re: RegExp) => reasons.some((r) => re.test(r)) || re.test(message);

  if (status === 403 && (has(/SERVICE_DISABLED|accessNotConfigured/i) || /has not been used in project|it is disabled/i.test(message))) {
    const project = /project[= ]+(\d{6,})/i.exec(message)?.[1] ?? GOOGLE_CLOUD_PROJECT;
    return new SchoolSyncError(enableApiText(project), "api_disabled");
  }
  if (has(/@?ClassroomApiDisabled|@?ProjectPermissionDenied|admin_policy_enforced|@?ClassroomDisabled/i)) {
    return new SchoolSyncError(ADMIN_BLOCKED, "admin_blocked");
  }
  if (status === 403 && (has(/ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficientPermissions/i) || /insufficient authentication scopes/i.test(message))) {
    return new SchoolSyncError(INSUFFICIENT_SCOPES, "insufficient_scopes");
  }
  if (status === 401) {
    return new SchoolSyncError(`Google rejected the school account's access token. ${CONNECT_HINT} again.`, "needs_signin");
  }
  if (status === 429 || status >= 500) {
    return new SchoolSyncError(`Google Classroom is busy or unavailable right now (HTTP ${status}); it will be retried.`, "transient", false);
  }
  return new SchoolSyncError(`${what} failed (HTTP ${status})${message ? `: ${message.slice(0, 240)}` : ""}`, "transient", false);
}

/** Translate a failure of the token machinery (integrations/google.ts GoogleAuthError, matched structurally). */
export function translateAuthError(e: unknown): SchoolSyncError {
  if (e instanceof SchoolSyncError) return e;
  const code = (e as { code?: unknown })?.code;
  const googleError = String((e as { googleError?: unknown })?.googleError ?? "");
  const message = e instanceof Error ? e.message : String(e);
  if (code === "invalid_grant" || googleError === "invalid_grant") return new SchoolSyncError(INVALID_GRANT, "needs_signin");
  if (/admin_policy_enforced/i.test(`${googleError} ${message}`)) return new SchoolSyncError(ADMIN_BLOCKED, "admin_blocked");
  if (code === "not_connected") return new SchoolSyncError(`School Google account not connected. ${CONNECT_HINT}.`, "not_connected");
  if (code === "not_configured") return new SchoolSyncError("Google OAuth client not configured. Add the client ID and secret in Settings → Google first.", "not_configured");
  return new SchoolSyncError(`Could not get a Google access token for the school account: ${message.slice(0, 240)}`, "transient", false);
}

/**
 * Text for a failed consent round-trip (the `error` Google appends to the
 * redirect). Note: when a Workspace admin blocks the app outright Google shows
 * its own "Access blocked" page and never redirects back; that case is covered
 * in docs/SCHOOL.md and by the same wording here.
 */
export function translateConsentError(error: string, description?: string | null): string {
  const text = `${error} ${description ?? ""}`;
  if (/admin_policy_enforced/i.test(text)) return ADMIN_BLOCKED;
  if (/access_denied/i.test(error)) {
    return (
      `Google did not grant access (access_denied). If you pressed Cancel, just try again. ` +
      `If Google said the app is blocked or needs admin review, your school's Workspace admin restricts third-party apps: ask them to allow the JARVIS OAuth client for Classroom. ` +
      `If it said the app is not verified or you are not a test user, add the school account under Test users on the OAuth consent screen of Google Cloud project ${GOOGLE_CLOUD_PROJECT}.`
    );
  }
  if (/org_internal/i.test(text)) {
    return `The OAuth consent screen of project ${GOOGLE_CLOUD_PROJECT} is set to Internal, so only accounts of that organisation can sign in. Switch it to External and add the school account as a test user.`;
  }
  if (/invalid_scope/i.test(text)) return `Google rejected the requested Classroom scopes (${error}). ${enableApiText(GOOGLE_CLOUD_PROJECT)}`;
  return `Google sign-in for the school account failed (${error}${description ? `: ${description.slice(0, 200)}` : ""}).`;
}

// ---------------------------------------------------------------------------
// provider
// ---------------------------------------------------------------------------

export interface ClassroomAccountInfo {
  configured: boolean;
  connected: boolean;
  email: string | null;
  missingScopes: string[];
  authError: string | null;
  sameAsPersonal: boolean;
  /** Last failed consent round-trip (null when fine). */
  connectError: string | null;
}

export interface ClassroomDeps {
  fetch: (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
  /** Access token of the school slot; throws a GoogleAuthError-like error. Never logged. */
  accessToken: () => Promise<string>;
  /** Drop the cached token after a 401 so one retry can refresh it. */
  invalidateToken?: () => void;
  account: () => ClassroomAccountInfo;
  /** Per-request timeout. */
  timeoutMs?: number;
}

/** What `status()` says for each connection situation (pure). */
export function classroomStatus(a: ClassroomAccountInfo): ProviderStatus {
  if (!a.configured) {
    return {
      state: "needs_setup",
      detail: "Google OAuth client not configured.",
      missing: ["Add your Google OAuth client ID and secret in Settings → Google.", `${CONNECT_HINT} and sign in with your school Google account.`],
      account: null,
    };
  }
  if (!a.connected) {
    return {
      state: "needs_setup",
      detail: a.connectError ?? "School Google account not connected.",
      missing: [
        `Enable the Google Classroom API in Google Cloud project ${GOOGLE_CLOUD_PROJECT}.`,
        "Add the school account as a test user on the OAuth consent screen (or publish the app).",
        `${CONNECT_HINT} and sign in with your school Google account (on this Mac).`,
      ],
      account: null,
    };
  }
  if (a.authError) return { state: "needs_signin", detail: INVALID_GRANT, missing: [`${CONNECT_HINT} again.`], account: a.email };
  if (a.missingScopes.length) return { state: "needs_signin", detail: INSUFFICIENT_SCOPES, missing: [`${CONNECT_HINT} again and keep every permission ticked.`], account: a.email };
  return {
    state: "ready",
    detail: a.sameAsPersonal
      ? `Connected as ${a.email}, which is also your personal Google connection. If your classes are on a school account, disconnect and connect that one.`
      : `Connected${a.email ? ` as ${a.email}` : ""} (read-only).`,
    missing: [],
    account: a.email,
  };
}

export class ClassroomProvider implements SchoolProvider {
  readonly id = "classroom" as const;
  readonly label = "Google Classroom";

  constructor(private readonly deps: ClassroomDeps) {}

  status(): ProviderStatus {
    return classroomStatus(this.deps.account());
  }

  private async get(path: string, query: Record<string, string>, what: string, retried = false): Promise<any> {
    let token: string;
    try {
      token = await this.deps.accessToken();
    } catch (e) {
      throw translateAuthError(e);
    }
    const u = new URL(`${CLASSROOM_API}${path}`);
    for (const [k, v] of Object.entries(query)) if (v !== "") u.searchParams.set(k, v);
    let r: { ok: boolean; status: number; text(): Promise<string> };
    try {
      r = await this.deps.fetch(u.toString(), { headers: { authorization: `Bearer ${token}`, accept: "application/json" }, signal: AbortSignal.timeout(this.deps.timeoutMs ?? 20_000) });
    } catch (e) {
      throw new SchoolSyncError(`Could not reach Google Classroom (${e instanceof Error ? e.message : String(e)}); it will be retried.`, "transient", false);
    }
    const raw = await r.text();
    let body: any = null;
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      /* not json */
    }
    if (r.ok) return body ?? {};
    if (r.status === 401 && !retried && this.deps.invalidateToken) {
      this.deps.invalidateToken();
      return this.get(path, query, what, true);
    }
    const err = translateClassroomError(r.status, body, what);
    (err as SchoolSyncError & { httpStatus?: number }).httpStatus = r.status;
    throw err;
  }

  /** Follow nextPageToken until the list is exhausted. */
  private async list(path: string, query: Record<string, string>, field: string, what: string): Promise<any[]> {
    const out: any[] = [];
    let pageToken = "";
    for (let page = 0; page < MAX_PAGES; page++) {
      const j = await this.get(path, { ...query, pageToken }, what);
      if (Array.isArray(j[field])) out.push(...j[field]);
      pageToken = typeof j.nextPageToken === "string" ? j.nextPageToken : "";
      if (!pageToken) break;
    }
    return out;
  }

  async sync(): Promise<SchoolSyncData> {
    const st = this.status();
    if (st.state !== "ready") throw new SchoolSyncError(st.detail, st.state === "needs_setup" ? "not_connected" : "needs_signin");

    const rawCourses = await this.list("/courses", { studentId: "me", courseStates: "ACTIVE", pageSize: "100" }, "courses", "List courses");
    const courses = rawCourses.filter((c) => c && c.id).map(normalizeCourse);
    const data: SchoolSyncData = { courses, assignments: [], grades: [], complete: [], warnings: [] };

    for (const course of courses) {
      const base = `/courses/${encodeURIComponent(course.id)}`;
      try {
        const [work, subs] = await Promise.all([
          this.list(`${base}/courseWork`, { pageSize: "100" }, "courseWork", `List coursework of ${course.name}`),
          // "-" = every coursework item of the course; userId=me = only my own submissions.
          this.list(`${base}/courseWork/-/studentSubmissions`, { userId: "me", pageSize: "100" }, "studentSubmissions", `List submissions of ${course.name}`),
        ]);
        const byWork = new Map<string, any>();
        for (const s of subs) {
          const key = String(s?.courseWorkId ?? "");
          const prev = byWork.get(key);
          if (!prev || (time(s.updateTime) ?? 0) >= (time(prev.updateTime) ?? 0)) byWork.set(key, s);
        }
        for (const cw of work) {
          if (!cw || !cw.id) continue;
          data.assignments.push(normalizeCourseWork(course, cw, byWork.get(String(cw.id))));
        }
        data.complete.push({ courseId: course.id });
      } catch (e) {
        // One unreadable course (a teacher's or admin's restriction) must not hide the others.
        // Account-level failures stop the whole sync so the owner gets the actionable text.
        const err = e instanceof SchoolSyncError ? e : new SchoolSyncError(String(e), "transient", false);
        const http = (err as SchoolSyncError & { httpStatus?: number }).httpStatus;
        if (err.needsOwner || (http !== 403 && http !== 404)) throw err;
        data.warnings.push(`${course.name}: could not be read (HTTP ${http}).`);
      }
    }
    if (data.warnings.length && !data.complete.length && courses.length) {
      throw new SchoolSyncError(`None of your ${courses.length} Classroom courses could be read: ${data.warnings[0]}`, "transient", false);
    }
    return data;
  }
}
