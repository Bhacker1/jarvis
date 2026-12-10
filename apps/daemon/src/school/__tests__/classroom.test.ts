// Google Classroom provider: normalisation, pagination over a mocked fetch,
// and translation of Google's failures into text the owner can act on.
// No network and no database: fetch and the token getter are injected.
import { describe, expect, test } from "bun:test";
import {
  capDescription,
  type ClassroomAccountInfo,
  type ClassroomDeps,
  ClassroomProvider,
  classroomStatus,
  DESCRIPTION_CAP,
  dueAtFrom,
  GOOGLE_CLOUD_PROJECT,
  normalizeCourse,
  normalizeCourseWork,
  translateAuthError,
  translateClassroomError,
  translateConsentError,
} from "../classroom";
import { SchoolSyncError } from "../types";

const READY: ClassroomAccountInfo = { configured: true, connected: true, email: "student@oldsaybrook.example", missingScopes: [], authError: null, sameAsPersonal: false, connectError: null };

type Reply = { status?: number; body: unknown };
/** A fake Classroom API: `routes` maps "path?pageToken" to a reply; every request is recorded. */
function fakeApi(routes: Record<string, Reply | Reply[]>, account: ClassroomAccountInfo = READY) {
  const calls: { path: string; query: Record<string, string>; auth: string }[] = [];
  let tokens = 0;
  let invalidated = 0;
  const deps: ClassroomDeps = {
    account: () => account,
    accessToken: async () => `tok-${++tokens}`,
    invalidateToken: () => void invalidated++,
    fetch: async (url, init) => {
      const u = new URL(url);
      const path = u.pathname.replace("/v1", "");
      const query = Object.fromEntries(u.searchParams);
      calls.push({ path, query, auth: init?.headers?.authorization ?? "" });
      const key = `${path}${query.pageToken ? `?${query.pageToken}` : ""}`;
      const entry = routes[key];
      const reply = Array.isArray(entry) ? entry.shift() : entry;
      if (!reply) return { ok: false, status: 404, text: async () => JSON.stringify({ error: { code: 404, message: `no route ${key}`, status: "NOT_FOUND" } }) };
      const status = reply.status ?? 200;
      return { ok: status >= 200 && status < 300, status, text: async () => (typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body)) };
    },
  };
  return { provider: new ClassroomProvider(deps), calls, stats: () => ({ tokens, invalidated }) };
}

const course = (id: string, name: string) => ({ id, name, section: "Period 2", alternateLink: `https://classroom.google.com/c/${id}`, courseState: "ACTIVE" });
const work = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  courseId: "c1",
  title: `Work ${id}`,
  description: "Read chapter 5.",
  alternateLink: `https://classroom.google.com/c/c1/a/${id}/details`,
  maxPoints: 20,
  workType: "ASSIGNMENT",
  updateTime: "2026-12-01T10:00:00Z",
  ...over,
});
const sub = (courseWorkId: string, state: string, over: Record<string, unknown> = {}) => ({ id: `s-${courseWorkId}`, courseWorkId, userId: "me", state, updateTime: "2026-12-02T10:00:00Z", ...over });

describe("normalisation", () => {
  test("dueDate + dueTime are UTC; omitted fields are zero; no dueDate means no due date", () => {
    expect(dueAtFrom({ year: 2026, month: 12, day: 12 }, { hours: 4, minutes: 59 })).toBe(Date.parse("2026-12-12T04:59:00Z"));
    expect(dueAtFrom({ year: 2026, month: 12, day: 12 }, { hours: 5 })).toBe(Date.parse("2026-12-12T05:00:00Z"));
    expect(dueAtFrom({ year: 2026, month: 12, day: 12 }, {})).toBe(Date.parse("2026-12-12T00:00:00Z"));
    expect(dueAtFrom({ year: 2026, month: 12, day: 12 }, undefined)).toBe(Date.parse("2026-12-12T23:59:00Z"));
    expect(dueAtFrom(undefined, { hours: 5 })).toBeNull();
    expect(dueAtFrom({ year: 2026, month: 12 }, { hours: 5 })).toBeNull();
  });

  test("descriptions are flattened and capped", () => {
    expect(capDescription("  line one\n\n   line two ")).toBe("line one line two");
    const long = capDescription("x".repeat(DESCRIPTION_CAP + 500))!;
    expect(long).toHaveLength(DESCRIPTION_CAP);
    expect(long.endsWith("…")).toBe(true);
    expect(capDescription("   ")).toBeNull();
    expect(capDescription(undefined)).toBeNull();
  });

  test("coursework joined with my submission carries every normalised field", () => {
    const c = normalizeCourse(course("c1", "  Algebra II "));
    expect(c).toEqual({ id: "c1", name: "Algebra II", section: "Period 2", room: null, link: "https://classroom.google.com/c/c1" });
    const a = normalizeCourseWork(
      c,
      work("w1", { dueDate: { year: 2026, month: 12, day: 11 }, dueTime: { hours: 4, minutes: 59 } }),
      sub("w1", "RETURNED", { late: true, assignedGrade: 18, draftGrade: 17, alternateLink: "https://classroom.google.com/c/c1/a/w1/submissions/by-status/and-sort-last-name/student/me", updateTime: "2026-12-05T12:00:00Z" }),
    );
    expect(a).toEqual({
      id: "w1",
      courseId: "c1",
      courseName: "Algebra II",
      title: "Work w1",
      description: "Read chapter 5.",
      dueAt: Date.parse("2026-12-11T04:59:00Z"),
      link: "https://classroom.google.com/c/c1/a/w1/submissions/by-status/and-sort-last-name/student/me",
      maxPoints: 20,
      workType: "ASSIGNMENT",
      submissionState: "RETURNED",
      late: true,
      missing: false,
      assignedGrade: 18,
      draftGrade: 17,
      category: null,
      scoreText: null,
      percent: null,
      letter: null,
      term: null,
      updatedAt: Date.parse("2026-12-05T12:00:00Z"),
    });
  });

  test("no submission yet means state NEW, the coursework link, and no grades", () => {
    const a = normalizeCourseWork({ id: "c1", name: "Algebra II" }, work("w2", { title: "  ", maxPoints: undefined }), undefined);
    expect(a).toMatchObject({ title: "Untitled assignment", submissionState: "NEW", late: false, assignedGrade: null, draftGrade: null, maxPoints: null, dueAt: null, link: "https://classroom.google.com/c/c1/a/w2/details" });
  });
});

describe("sync over a mocked Classroom API", () => {
  test("paginates courses, coursework and submissions, and joins them", async () => {
    const api = fakeApi({
      "/courses": { body: { courses: [course("c1", "Algebra II")], nextPageToken: "p2" } },
      "/courses?p2": { body: { courses: [course("c2", "English 10")] } },
      "/courses/c1/courseWork": { body: { courseWork: [work("w1", { dueDate: { year: 2026, month: 12, day: 11 }, dueTime: { hours: 4, minutes: 59 } })], nextPageToken: "w-p2" } },
      "/courses/c1/courseWork?w-p2": { body: { courseWork: [work("w2"), work("w3")] } },
      "/courses/c1/courseWork/-/studentSubmissions": { body: { studentSubmissions: [sub("w1", "TURNED_IN")], nextPageToken: "s-p2" } },
      "/courses/c1/courseWork/-/studentSubmissions?s-p2": { body: { studentSubmissions: [sub("w2", "CREATED"), sub("w3", "RECLAIMED_BY_STUDENT", { late: true })] } },
      "/courses/c2/courseWork": { body: {} }, // a course without coursework answers {}
      "/courses/c2/courseWork/-/studentSubmissions": { body: {} },
    });
    const data = await api.provider.sync();

    expect(data.courses.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(data.assignments.map((a) => [a.id, a.courseName, a.submissionState, a.late])).toEqual([
      ["w1", "Algebra II", "TURNED_IN", false],
      ["w2", "Algebra II", "CREATED", false],
      ["w3", "Algebra II", "RECLAIMED_BY_STUDENT", true],
    ]);
    expect(data.complete).toEqual([{ courseId: "c1" }, { courseId: "c2" }]);
    expect(data.warnings).toEqual([]);
    expect(data.grades).toEqual([]);

    // The documented list parameters, and every page followed exactly once.
    const first = api.calls[0]!;
    expect(first.path).toBe("/courses");
    expect(first.query).toMatchObject({ studentId: "me", courseStates: "ACTIVE" });
    expect(api.calls.filter((c) => c.path === "/courses").map((c) => c.query.pageToken ?? "")).toEqual(["", "p2"]);
    const subsCall = api.calls.find((c) => c.path === "/courses/c1/courseWork/-/studentSubmissions")!;
    expect(subsCall.query).toMatchObject({ userId: "me" });
    expect(api.calls).toHaveLength(8);
    expect(api.calls.every((c) => c.auth.startsWith("Bearer tok-"))).toBe(true);
  });

  test("a 401 drops the cached token and retries once", async () => {
    const api = fakeApi({
      "/courses": [{ status: 401, body: { error: { code: 401, message: "Invalid Credentials", status: "UNAUTHENTICATED" } } }, { body: { courses: [] } }],
    });
    const data = await api.provider.sync();
    expect(data.courses).toEqual([]);
    expect(api.stats()).toEqual({ tokens: 2, invalidated: 1 });
  });

  test("a second 401 is reported as needing a reconnect", async () => {
    const unauthorized = { status: 401, body: { error: { code: 401, message: "Invalid Credentials", status: "UNAUTHENTICATED" } } };
    const api = fakeApi({ "/courses": [unauthorized, unauthorized] });
    const err = (await api.provider.sync().catch((e) => e)) as SchoolSyncError;
    expect(err).toBeInstanceOf(SchoolSyncError);
    expect(err.code).toBe("needs_signin");
    expect(err.needsOwner).toBe(true);
  });

  test("one unreadable course becomes a warning and is not marked complete", async () => {
    const denied = { status: 403, body: { error: { code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED" } } };
    const api = fakeApi({
      "/courses": { body: { courses: [course("c1", "Algebra II"), course("c2", "English 10")] } },
      "/courses/c1/courseWork": denied,
      "/courses/c1/courseWork/-/studentSubmissions": denied,
      "/courses/c2/courseWork": { body: { courseWork: [work("w9")] } },
      "/courses/c2/courseWork/-/studentSubmissions": { body: {} },
    });
    const data = await api.provider.sync();
    expect(data.complete).toEqual([{ courseId: "c2" }]); // nothing of c1 may be marked removed
    expect(data.assignments.map((a) => a.id)).toEqual(["w9"]);
    expect(data.warnings).toEqual(["Algebra II: could not be read (HTTP 403)."]);
  });

  test("an account-level failure inside a course stops the whole sync with the actionable text", async () => {
    const api = fakeApi({
      "/courses": { body: { courses: [course("c1", "Algebra II")] } },
      "/courses/c1/courseWork": { status: 403, body: { error: { code: 403, message: "Request had insufficient authentication scopes.", status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } } },
      "/courses/c1/courseWork/-/studentSubmissions": { body: {} },
    });
    const err = (await api.provider.sync().catch((e) => e)) as SchoolSyncError;
    expect(err.code).toBe("insufficient_scopes");
  });

  test("a network failure is transient", async () => {
    const provider = new ClassroomProvider({
      account: () => READY,
      accessToken: async () => "tok",
      fetch: async () => {
        throw new Error("getaddrinfo ENOTFOUND classroom.googleapis.com");
      },
    });
    const err = (await provider.sync().catch((e) => e)) as SchoolSyncError;
    expect(err.code).toBe("transient");
    expect(err.needsOwner).toBe(false);
    expect(err.message).toContain("Could not reach Google Classroom");
  });

  test("a revoked refresh token surfaces as needs_signin with the 7-day Testing note", async () => {
    const provider = new ClassroomProvider({
      account: () => READY,
      accessToken: async () => {
        throw Object.assign(new Error("Token has been expired or revoked."), { code: "invalid_grant", googleError: "invalid_grant" });
      },
      fetch: async () => {
        throw new Error("must not be called");
      },
    });
    const err = (await provider.sync().catch((e) => e)) as SchoolSyncError;
    expect(err.code).toBe("needs_signin");
    expect(err.message).toContain("invalid_grant");
    expect(err.message).toContain("7 days");
    expect(err.message).toContain("test user");
  });

  test("sync refuses to run while not connected", async () => {
    const api = fakeApi({}, { ...READY, connected: false });
    const err = (await api.provider.sync().catch((e) => e)) as SchoolSyncError;
    expect(err.code).toBe("not_connected");
    expect(api.calls).toHaveLength(0);
  });
});

describe("error translation", () => {
  test("Classroom API not enabled → exact enable instruction with the project number", () => {
    const modern = translateClassroomError(403, {
      error: {
        code: 403,
        message: "Google Classroom API has not been used in project 1053867905518 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/classroom.googleapis.com/overview?project=1053867905518 then retry.",
        status: "PERMISSION_DENIED",
        details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED", domain: "googleapis.com" }],
      },
    });
    expect(modern.code).toBe("api_disabled");
    expect(modern.needsOwner).toBe(true);
    expect(modern.message).toContain(`Enable the Google Classroom API in Google Cloud project ${GOOGLE_CLOUD_PROJECT}`);

    const legacy = translateClassroomError(403, { error: { code: 403, message: "Access Not Configured.", errors: [{ reason: "accessNotConfigured", domain: "usageLimits" }] } });
    expect(legacy.code).toBe("api_disabled");
    expect(legacy.message).toContain("project 1053867905518");

    // A different project in Google's message is reported as that project.
    const other = translateClassroomError(403, { error: { code: 403, message: "Google Classroom API has not been used in project 424242424242 before or it is disabled.", status: "PERMISSION_DENIED" } });
    expect(other.message).toContain("project 424242424242");
  });

  test("admin block, insufficient scopes, expired token, throttling, unknown", () => {
    const admin = translateClassroomError(403, { error: { code: 403, message: "@ProjectPermissionDenied The Developer Console project is not permitted to make this request.", status: "PERMISSION_DENIED" } });
    expect(admin.code).toBe("admin_blocked");
    expect(admin.message).toContain("Workspace admin");

    const scopes = translateClassroomError(403, { error: { code: 403, message: "Request had insufficient authentication scopes.", status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } });
    expect(scopes.code).toBe("insufficient_scopes");
    expect(scopes.message).toContain("Connect Google Classroom");

    expect(translateClassroomError(401, { error: { code: 401, message: "Invalid Credentials" } }).code).toBe("needs_signin");
    for (const status of [429, 500, 503]) {
      const e = translateClassroomError(status, { error: { code: status, message: "backend" } });
      expect(e.code).toBe("transient");
      expect(e.needsOwner).toBe(false);
    }
    const plain = translateClassroomError(403, { error: { code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED" } }, "List coursework of Art");
    expect(plain.code).toBe("transient");
    expect(plain.message).toBe("List coursework of Art failed (HTTP 403): The caller does not have permission");
    expect(translateClassroomError(502, null).code).toBe("transient"); // an HTML error page
  });

  test("token machinery failures", () => {
    expect(translateAuthError(Object.assign(new Error("x"), { code: "not_connected" })).code).toBe("not_connected");
    expect(translateAuthError(Object.assign(new Error("x"), { code: "not_configured" })).code).toBe("not_configured");
    expect(translateAuthError(Object.assign(new Error("admin_policy_enforced"), { code: "token_error", googleError: "access_denied" })).code).toBe("admin_blocked");
    const transient = translateAuthError(new Error("fetch failed"));
    expect(transient.code).toBe("transient");
    expect(transient.needsOwner).toBe(false);
    const same = new SchoolSyncError("kept", "layout");
    expect(translateAuthError(same)).toBe(same);
  });

  test("consent-screen failures (the error Google appends to the redirect)", () => {
    expect(translateConsentError("access_denied", "admin_policy_enforced")).toContain("Workspace admin");
    const denied = translateConsentError("access_denied");
    expect(denied).toContain("access_denied");
    expect(denied).toContain("Test users");
    expect(denied).toContain(GOOGLE_CLOUD_PROJECT);
    expect(translateConsentError("org_internal")).toContain("External");
    expect(translateConsentError("invalid_scope")).toContain("Enable the Google Classroom API");
    expect(translateConsentError("server_error", "try later")).toBe("Google sign-in for the school account failed (server_error: try later).");
  });
});

describe("classroomStatus", () => {
  test("needs_setup lists the exact remaining steps", () => {
    const unconfigured = classroomStatus({ ...READY, configured: false, connected: false });
    expect(unconfigured.state).toBe("needs_setup");
    expect(unconfigured.missing).toHaveLength(2);
    expect(unconfigured.missing[0]).toContain("client ID");

    const fresh = classroomStatus({ ...READY, connected: false, email: null });
    expect(fresh.state).toBe("needs_setup");
    expect(fresh.detail).toBe("School Google account not connected.");
    expect(fresh.missing).toHaveLength(3);
    expect(fresh.missing[0]).toContain("Enable the Google Classroom API in Google Cloud project 1053867905518");
    expect(fresh.missing[1]).toContain("test user");
    expect(fresh.missing[2]).toContain("Connect Google Classroom");

    // The last failed consent round-trip replaces the generic line.
    expect(classroomStatus({ ...READY, connected: false, connectError: "Google did not grant access (access_denied)." }).detail).toContain("access_denied");
  });

  test("a rejected token or missing scopes ask for a reconnect; otherwise ready", () => {
    expect(classroomStatus({ ...READY, authError: "Token has been expired or revoked." })).toMatchObject({ state: "needs_signin", account: READY.email });
    expect(classroomStatus({ ...READY, missingScopes: ["https://www.googleapis.com/auth/classroom.coursework.me.readonly"] }).state).toBe("needs_signin");
    expect(classroomStatus(READY)).toMatchObject({ state: "ready", missing: [], account: READY.email });
    expect(classroomStatus({ ...READY, sameAsPersonal: true }).detail).toContain("personal Google connection");
  });
});
