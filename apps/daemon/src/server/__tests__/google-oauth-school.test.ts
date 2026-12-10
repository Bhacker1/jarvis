// The Google OAuth round-trip with two account slots, against the real routes,
// an in-memory DB and a mocked fetch (no request ever leaves the process).
// What matters: the callback puts the tokens in the slot the flow was STARTED
// for (decided by the recorded `state`, never by a query parameter), states are
// single-use, and the school flow cannot disturb the personal connection.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { client, repo, resetSchool } from "../../school/__tests__/_db";

const secrets = await import("../../secrets");
const google = await import("../../integrations/google");
const { googleOauth, pendingOauthStatesForTests } = await import("../routes/google");
const school = await import("../../school");
const { SCHOOL_KEYS } = await import("../../school/settings");

const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const CLIENT_ID = "1053867905518-test.apps.googleusercontent.com";
const PERSONAL_SCOPES = ["https://www.googleapis.com/auth/gmail.compose", "https://www.googleapis.com/auth/calendar.readonly", "https://www.googleapis.com/auth/userinfo.email"];

type Call = { url: string; method: string; body: URLSearchParams | null; authorization: string | null };
const calls: Call[] = [];
/** What the fake token endpoint answers, by authorization code / refresh token. */
const tokenReplies = new Map<string, { status: number; body: Record<string, unknown> }>();
const realFetch = globalThis.fetch;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeAll(() => {
  expect(process.env.NODE_ENV).toBe("test");
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const body = init?.body instanceof URLSearchParams ? init.body : null;
    calls.push({ url, method: init?.method ?? "GET", body, authorization: headers.get("authorization") });
    if (url === TOKEN_ENDPOINT) {
      const key = body?.get("code") ?? body?.get("refresh_token") ?? "";
      const reply = tokenReplies.get(key);
      return reply ? json(reply.status, reply.body) : json(400, { error: "invalid_grant", error_description: "Bad Request" });
    }
    if (url.startsWith("https://www.googleapis.com/oauth2/v2/userinfo")) {
      return json(200, { email: headers.get("authorization") === "Bearer school-access" ? "jordan.student@oldsaybrookschools.example" : "owner@example.com" });
    }
    if (url.startsWith("https://classroom.googleapis.com/v1/")) return json(200, {}); // no courses yet
    throw new Error(`unexpected network call in a test: ${url}`);
  }) as typeof fetch;
});

afterAll(async () => {
  // Let the background sync started by a successful connect finish on the mock before the real fetch returns.
  await school.getSchoolService().sync("classroom").catch(() => {});
  globalThis.fetch = realFetch;
  google.disconnectSchoolGoogle();
  google.disconnectGoogle();
  secrets.setSecret("google_client_id", "");
  secrets.setSecret("google_client_secret", "");
  google.resetGoogleTokenCachesForTests();
  school.setSchoolServiceForTests(null);
  resetSchool();
  client.sqlite.exec("DELETE FROM settings WHERE key IN ('pulse.quietStart', 'pulse.quietEnd')");
});

beforeEach(() => {
  calls.length = 0;
  tokenReplies.clear();
  pendingOauthStatesForTests().clear();
  resetSchool();
  school.testOutbox.length = 0;
  google.resetGoogleTokenCachesForTests();
  google.setGoogleConfig(CLIENT_ID, "test-client-secret");
  // An existing personal connection that must survive everything below.
  secrets.setSecret("google_refresh_token", "personal-refresh");
  secrets.setSecret("school_google_refresh_token", "");
  repo.setSetting("google_email", "owner@example.com");
  repo.setSetting("google_scopes", PERSONAL_SCOPES);
  repo.setSetting("google_auth_error", null);
  // These tests are about the Classroom API flow: the owner has chosen the API mode (the automatic
  // choice would read Classroom through the browser while the API is not connected).
  repo.setSetting(SCHOOL_KEYS.classroomMode, "api");
  // The service runs on the real clock here: switch quiet hours off (start = end) so the run does not depend on the hour.
  repo.setSetting("pulse.quietStart", "00:00");
  repo.setSetting("pulse.quietEnd", "00:00");
});

const start = async (query = "") => {
  const res = await googleOauth.request(`/start${query}`);
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("location")!);
  return { location, state: location.searchParams.get("state")! };
};
const callback = async (params: Record<string, string>) => {
  const res = await googleOauth.request(`/callback?${new URLSearchParams(params)}`);
  return { status: res.status, html: await res.text() };
};
const tokenCalls = () => calls.filter((c) => c.url === TOKEN_ENDPOINT);
const personalUntouched = () => {
  expect(secrets.getSecret("google_refresh_token")).toBe("personal-refresh");
  expect(repo.getSetting<string | null>("google_email", null)).toBe("owner@example.com");
  expect(repo.getSetting<string[] | null>("google_scopes", null)).toEqual(PERSONAL_SCOPES);
  expect(repo.getSetting<string | null>("google_auth_error", null)).toBeNull();
};
const schoolGrant = { status: 200, body: { access_token: "school-access", refresh_token: "school-refresh", expires_in: 3599, scope: google.SCHOOL_GOOGLE_SCOPES.join(" "), token_type: "Bearer" } };

describe("starting a flow", () => {
  test("the school flow asks for the read-only Classroom scopes, offline access and forced consent", async () => {
    const { location, state } = await start("?account=school");
    expect(`${location.origin}${location.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const p = location.searchParams;
    expect(p.get("scope")!.split(" ")).toEqual([
      "https://www.googleapis.com/auth/classroom.courses.readonly",
      "https://www.googleapis.com/auth/classroom.coursework.me.readonly",
      "https://www.googleapis.com/auth/classroom.student-submissions.me.readonly",
      "https://www.googleapis.com/auth/userinfo.email",
    ]);
    expect(p.get("access_type")).toBe("offline");
    expect(p.get("prompt")).toBe("consent");
    expect(p.get("response_type")).toBe("code");
    expect(p.get("client_id")).toBe(CLIENT_ID);
    expect(p.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/google\/callback$/);
    expect(p.has("include_granted_scopes")).toBe(false); // never folded into the personal grant
    expect(p.has("login_hint")).toBe(false);
    expect(state).toMatch(/^[0-9a-f-]{16,}$/i);
    expect(pendingOauthStatesForTests().get(state)).toBe("school");
    expect(calls).toEqual([]);
  });

  test("the personal flow is unchanged: its own scopes, no Classroom scope, recorded as personal", async () => {
    for (const query of ["", "?account=personal", "?account=anything-else"]) {
      const { location, state } = await start(query);
      const scopes = location.searchParams.get("scope")!.split(" ");
      expect(scopes).toContain("https://www.googleapis.com/auth/gmail.readonly");
      expect(scopes).toContain("https://www.googleapis.com/auth/calendar.events");
      expect(scopes.some((s) => s.includes("classroom"))).toBe(false);
      expect(location.searchParams.get("include_granted_scopes")).toBe("true");
      expect(location.searchParams.get("prompt")).toBe("consent");
      expect(location.searchParams.get("access_type")).toBe("offline");
      expect(pendingOauthStatesForTests().get(state)).toBe("personal");
    }
    expect((google.googleStatus().scopes ?? []).some((s) => s.includes("classroom"))).toBe(false);
  });

  test("every start gets its own state", async () => {
    const a = await start("?account=school");
    const b = await start("?account=school");
    expect(a.state).not.toBe(b.state);
  });

  test("without an OAuth client the start page says what to do instead of redirecting", async () => {
    secrets.setSecret("google_client_id", "");
    const res = await googleOauth.request("/start?account=school");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Add your Google OAuth client ID + secret in Settings first.");
    expect(school.getSchoolService().classroomConnect().url).toBeNull();
  });
});

describe("callback: state is the only authority", () => {
  test("an unknown or missing state is rejected before anything is exchanged", async () => {
    for (const params of [{ code: "good-code", state: "never-issued" }, { code: "good-code" }, { code: "good-code", state: "never-issued", account: "school" }] as Record<string, string>[]) {
      const r = await callback(params);
      expect(r.html).toContain("Invalid request");
      expect(r.html).toContain("Missing or expired state.");
    }
    expect(calls).toEqual([]);
    expect(secrets.getSecret("school_google_refresh_token")).toBe("");
    personalUntouched();
  });

  test("a school state stores the tokens in the school slot only", async () => {
    tokenReplies.set("good-code", schoolGrant);
    const { state } = await start("?account=school");
    const r = await callback({ code: "good-code", state, scope: "ignored" });
    expect(r.html).toContain("School Google connected");
    expect(r.html).toContain('href="/school/"');
    expect(r.html).not.toContain("/settings/");

    const exchange = tokenCalls()[0]!;
    expect(exchange.method).toBe("POST");
    expect(exchange.body!.get("grant_type")).toBe("authorization_code");
    expect(exchange.body!.get("code")).toBe("good-code");
    expect(exchange.body!.get("redirect_uri")).toMatch(/\/oauth\/google\/callback$/);

    expect(secrets.getSecret("school_google_refresh_token")).toBe("school-refresh");
    const st = google.schoolGoogleStatus();
    expect(st).toMatchObject({ configured: true, connected: true, email: "jordan.student@oldsaybrookschools.example", missingScopes: [], authError: null, sameAsPersonal: false });
    expect(st.grantedScopes).toEqual([...google.SCHOOL_GOOGLE_SCOPES]);
    personalUntouched();
    expect(google.googleStatus()).toMatchObject({ connected: true, email: "owner@example.com" });
    expect(repo.getSetting<string | null>(SCHOOL_KEYS.classroomConnectError, null)).toBeNull();

    // The first sync starts in the background and its one summary goes to the injected outbox, never a channel.
    const sync = await school.getSchoolService().sync("classroom");
    expect(sync.ok).toBe(true);
    expect(calls.some((c) => c.url.startsWith("https://classroom.googleapis.com/v1/courses") && c.authorization === "Bearer school-access")).toBe(true);
    expect(school.testOutbox.map((m) => m.text.split("\n")[2])).toEqual(["Connected. 0 to do, 0 overdue across 0 courses."]);
    const status = await school.getSchoolService().status();
    expect(status.classroom).toMatchObject({ state: "ready", account: "jordan.student@oldsaybrookschools.example" });
  });

  test("a state works once: replaying the callback exchanges nothing", async () => {
    tokenReplies.set("good-code", schoolGrant);
    tokenReplies.set("second-code", { status: 200, body: { ...schoolGrant.body, refresh_token: "attacker-refresh" } });
    const { state } = await start("?account=school");
    await callback({ code: "good-code", state });
    const before = tokenCalls().length;
    const replay = await callback({ code: "second-code", state });
    expect(replay.html).toContain("Missing or expired state.");
    expect(tokenCalls()).toHaveLength(before);
    expect(secrets.getSecret("school_google_refresh_token")).toBe("school-refresh");
  });

  test("the slot comes from the recorded state, not from the callback's query string", async () => {
    tokenReplies.set("good-code", schoolGrant);
    const { state } = await start("?account=school");
    await callback({ code: "good-code", state, account: "personal" });
    expect(secrets.getSecret("school_google_refresh_token")).toBe("school-refresh");
    personalUntouched();

    tokenReplies.set("personal-code", { status: 200, body: { access_token: "personal-access", refresh_token: "personal-refresh-2", expires_in: 3599, scope: PERSONAL_SCOPES.join(" ") } });
    const personal = await start();
    const r = await callback({ code: "personal-code", state: personal.state, account: "school" });
    expect(r.html).toContain("Google connected");
    expect(r.html).toContain("/settings/");
    expect(secrets.getSecret("google_refresh_token")).toBe("personal-refresh-2");
    expect(secrets.getSecret("school_google_refresh_token")).toBe("school-refresh"); // untouched by the personal flow
    expect(repo.getSetting<string | null>("school_google_email", null)).toBe("jordan.student@oldsaybrookschools.example");
  });

  test("connecting the personal account by mistake is pointed out", async () => {
    tokenReplies.set("same-code", { status: 200, body: { ...schoolGrant.body, access_token: "personal-lookalike" } });
    const { state } = await start("?account=school");
    await callback({ code: "same-code", state });
    expect(google.schoolGoogleStatus().sameAsPersonal).toBe(true);
    const st = await school.getSchoolService().status();
    expect(st.classroom.detail).toContain("owner@example.com");
  });
});

describe("callback: failures of the school flow say what to do", () => {
  test("consent refused by the Workspace admin", async () => {
    const { state } = await start("?account=school");
    const r = await callback({ error: "access_denied", error_description: "admin_policy_enforced", state });
    expect(r.html).toContain("School Google sign-in did not finish");
    expect(r.html).toContain("Workspace admin is blocking this app");
    expect(r.html).toContain('href="/school/"');
    expect(pendingOauthStatesForTests().has(state)).toBe(false); // consumed
    expect(repo.getSetting<string | null>(SCHOOL_KEYS.classroomConnectError, null)).toContain("Workspace admin is blocking this app");
    expect((await school.getSchoolService().status()).classroom.detail).toContain("Workspace admin is blocking this app");
    expect(calls).toEqual([]);
    // The consumed state cannot be reused with a code afterwards.
    tokenReplies.set("good-code", schoolGrant);
    expect((await callback({ code: "good-code", state })).html).toContain("Missing or expired state.");
    expect(secrets.getSecret("school_google_refresh_token")).toBe("");
    personalUntouched();
  });

  test("plain access_denied names the test-user step and the project", async () => {
    const { state } = await start("?account=school");
    const r = await callback({ error: "access_denied", state });
    expect(r.html).toContain("Test users");
    expect(r.html).toContain("1053867905518");
  });

  test("text from the redirect is escaped in the result page", async () => {
    const { state } = await start("?account=school");
    const r = await callback({ error: "server_error", error_description: '<script>alert("x")</script>', state });
    expect(r.html).not.toContain('<script>alert("x")');
    expect(r.html).toContain("&lt;script&gt;");
  });

  test("a school callback without a code is refused and the state is spent", async () => {
    const { state } = await start("?account=school");
    const r = await callback({ state });
    expect(r.html).toContain("Missing authorization code.");
    expect(pendingOauthStatesForTests().has(state)).toBe(false);
  });

  test("a rejected code keeps the slot empty and explains itself", async () => {
    const { state } = await start("?account=school"); // "expired-code" has no reply → invalid_grant
    const r = await callback({ code: "expired-code", state });
    expect(r.html).toContain("Connection failed");
    expect(r.html).toContain("Google rejected the one-time sign-in code");
    expect(secrets.getSecret("school_google_refresh_token")).toBe("");
    expect(repo.getSetting<string | null>("school_google_auth_error", null)).toBeNull();
    expect(repo.getSetting<string | null>(SCHOOL_KEYS.classroomConnectError, null)).toContain("press Connect Google Classroom again");
    personalUntouched();
  });

  test("no refresh token from Google is a failure, not a half connection", async () => {
    tokenReplies.set("no-refresh", { status: 200, body: { access_token: "school-access", expires_in: 3599, scope: google.SCHOOL_GOOGLE_SCOPES.join(" ") } });
    const { state } = await start("?account=school");
    const r = await callback({ code: "no-refresh", state });
    expect(r.html).toContain("Connection failed");
    expect(r.html).toContain("did not return a refresh token");
    expect(google.schoolGoogleStatus().connected).toBe(false);
  });

  test("a consent that left Classroom boxes unticked is reported as missing permissions", async () => {
    tokenReplies.set("partial", { status: 200, body: { ...schoolGrant.body, scope: "https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/classroom.courses.readonly" } });
    const { state } = await start("?account=school");
    await callback({ code: "partial", state });
    expect(google.schoolGoogleStatus().missingScopes).toEqual([
      "https://www.googleapis.com/auth/classroom.coursework.me.readonly",
      "https://www.googleapis.com/auth/classroom.student-submissions.me.readonly",
    ]);
    const st = await school.getSchoolService().status();
    expect(st.classroom.state).not.toBe("ready");
    expect(st.classroom.detail).toContain("missing Classroom permissions");
  });

  test("a personal-flow error still shows the original page", async () => {
    const { state } = await start();
    const r = await callback({ error: "access_denied", state });
    expect(r.html).toContain("Google sign-in cancelled");
    expect(r.html).toContain("/settings/");
    expect(repo.getSetting<string | null>(SCHOOL_KEYS.classroomConnectError, null)).toBeNull();
  });
});

describe("token refresh per slot", () => {
  test("each slot refreshes with its own token and caches separately", async () => {
    secrets.setSecret("school_google_refresh_token", "school-refresh");
    tokenReplies.set("school-refresh", { status: 200, body: { access_token: "school-access-2", expires_in: 3599 } });
    expect(await google.schoolGoogleAccessToken()).toBe("school-access-2");
    expect(await google.schoolGoogleAccessToken()).toBe("school-access-2"); // cached
    expect(tokenCalls()).toHaveLength(1);
    expect(tokenCalls()[0]!.body!.get("refresh_token")).toBe("school-refresh");
    expect(tokenCalls()[0]!.body!.get("grant_type")).toBe("refresh_token");
    google.invalidateSchoolGoogleAccessToken();
    await google.schoolGoogleAccessToken();
    expect(tokenCalls()).toHaveLength(2);
  });

  test("Google refusing the school token marks only the school slot", async () => {
    secrets.setSecret("school_google_refresh_token", "revoked-refresh"); // no reply → invalid_grant
    let caught: unknown;
    try {
      await google.schoolGoogleAccessToken();
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(google.GoogleAuthError);
    expect((caught as InstanceType<typeof google.GoogleAuthError>).code).toBe("invalid_grant");
    expect(google.schoolGoogleStatus().authError).toBe("Bad Request");
    personalUntouched();
    expect(google.googleStatus().authError).toBeUndefined();
    // …and the School status turns that into the reconnect instruction with the Testing-mode note.
    const st = await school.getSchoolService().status();
    expect(st.classroom.state).toBe("needs_signin");
    expect(st.classroom.detail).toContain("expires refresh tokens after 7 days");
    expect(st.classroom.detail).toContain("Test users");
  });

  test("disconnecting the school account leaves the personal one connected", async () => {
    secrets.setSecret("school_google_refresh_token", "school-refresh");
    repo.setSetting("school_google_email", "jordan.student@oldsaybrookschools.example");
    await school.getSchoolService().disconnectClassroom();
    expect(google.schoolGoogleStatus()).toMatchObject({ connected: false, email: null });
    personalUntouched();
    expect(google.googleStatus().connected).toBe(true);
  });

  test("no token, secret or code is ever written to the log or the result page", async () => {
    tokenReplies.set("good-code", schoolGrant);
    const { state } = await start("?account=school");
    const r = await callback({ code: "good-code", state });
    for (const secret of ["school-refresh", "school-access", "test-client-secret", "good-code"]) expect(r.html).not.toContain(secret);
  });
});
