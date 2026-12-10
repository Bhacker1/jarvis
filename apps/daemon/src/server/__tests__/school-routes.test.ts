// /api/school/* through the real Hono app (auth layer included) against a
// SchoolService built on fakes: sane not-connected answers, input validation,
// status codes, and which callers may reach what.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { SchoolAssignmentList, SchoolGrades, SchoolOverview, SchoolSigninResult, SchoolStatus, SchoolSyncResult } from "@jarvis/shared";
import { resetSchool } from "../../school/__tests__/_db";
import { type Harness, READY, T0, backlog, classroomData, harness } from "../../school/__tests__/_harness";
import { SCHOOL_KEYS } from "../../school/settings";
import { DAY_MS } from "../../school/time";

const mk2 = await import("../../db/repo-mk2");
const { app } = await import("../app");
const school = await import("../../school");
const { INTERNAL_HEADER, getInternalToken, sign } = await import("../../core/internal-token");

const HOST = "127.0.0.1:4321";
const owner = () => ({ [INTERNAL_HEADER]: getInternalToken() });
const send = (path: string, method = "GET", body?: unknown, headers: Record<string, string> = owner()) =>
  app.request(`/api/school${path}`, {
    method,
    headers: { host: HOST, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
const get = async <T>(path: string): Promise<T> => {
  const res = await send(path);
  expect(res.status).toBe(200);
  return (await res.json()) as T;
};

let h: Harness;
beforeEach(() => {
  resetSchool();
  h = harness();
  school.setSchoolServiceForTests(h.service);
});
afterAll(() => {
  school.setSchoolServiceForTests(null);
  resetSchool();
});

describe("auth", () => {
  test("no cookie and no internal token: refused", async () => {
    for (const [path, method] of [["/status", "GET"], ["/overview", "GET"], ["/sync", "POST"], ["/powerschool/signin", "POST"], ["/settings", "PUT"]] as const) {
      const res = await send(path, method, method === "GET" ? undefined : {}, {});
      expect([401, 403]).toContain(res.status);
    }
    expect(h.classroom.calls + h.powerschool.calls + h.powerschool.signins).toBe(0);
  });

  test("the UI cookie works for reads and writes", async () => {
    const cookie = ((await app.request("/", { headers: { host: HOST } })).headers.get("set-cookie") ?? "").split(";")[0]!;
    const auth = { cookie, origin: `http://${HOST}` };
    expect((await send("/status", "GET", undefined, auth)).status).toBe(200);
    expect((await send("/sync", "POST", { source: "all" }, auth)).status).toBe(200);
  });

  test("a protocol run's token can read but not sync, sign in, disconnect or change settings", async () => {
    const p = mk2.createProtocol({ name: "school scope", goal: "x", definition: { kind: "script", source: "console.log(1)" }, trigger: { type: "manual" }, policy: "auto", status: "active" } as Parameters<typeof mk2.createProtocol>[0]);
    const run = mk2.createProtocolRun({ protocolId: p.id, trigger: "manual" });
    mk2.startProtocolRun(run.id);
    const auth = { [INTERNAL_HEADER]: sign(run.id) };
    for (const path of ["/status", "/overview", "/assignments", "/grades"]) expect((await send(path, "GET", undefined, auth)).status).toBe(200);
    for (const [path, method] of [["/sync", "POST"], ["/classroom/connect", "POST"], ["/classroom/disconnect", "POST"], ["/powerschool/signin", "POST"], ["/powerschool/disconnect", "POST"], ["/settings", "PUT"], ["/reminders/test", "POST"]] as const) {
      expect((await send(path, method, {}, auth)).status).toBe(403);
    }
    expect(h.powerschool.signins).toBe(0);
    expect(h.outbox).toEqual([]);
    mk2.finishProtocolRun(run.id, { status: "succeeded", outputText: "done" });
  });
});

describe("not connected", () => {
  test("GET /status", async () => {
    const st = await get<SchoolStatus>("/status");
    expect(st.connected).toBe(false);
    expect(st.classroom).toMatchObject({ id: "classroom", state: "needs_setup", lastSuccessAt: null, nextSyncAt: null });
    expect(st.classroom.missing.length).toBeGreaterThan(0);
    expect(st.powerschool).toMatchObject({ id: "powerschool", state: "needs_setup", signinInProgress: false });
    expect(st.counts).toEqual({ todo: 0, dueSoon: 0, dueToday: 0, overdue: 0, courses: 0 });
    expect(st.reminders).toMatchObject({ enabled: true, digestTime: "15:30", leadHours: [24, 2], tag: "🎓 SCHOOL", channel: "telegram" });
  });

  test("GET /overview, /assignments, /grades are empty but well formed", async () => {
    const o = await get<SchoolOverview>("/overview");
    expect(o.todo).toEqual({ today: [], tomorrow: [], week: [], later: [], noDue: [] });
    expect(o.overdue).toEqual({ total: 0, courses: [] });
    expect(o.status.connected).toBe(false);
    expect(await get<SchoolAssignmentList>("/assignments")).toEqual({ total: 0, assignments: [] });
    expect(await get<SchoolGrades>("/grades")).toMatchObject({ source: "none", classes: [], recentChanges: [] });
  });

  test("POST /sync skips both sources cleanly", async () => {
    const res = await send("/sync", "POST", {});
    expect(res.status).toBe(200);
    const r = (await res.json()) as SchoolSyncResult;
    expect(r).toMatchObject({ ok: true, classroom: "skipped: School Google account not connected.", powerschool: "skipped: Not signed in to PowerSchool yet." });
    expect(h.classroom.calls + h.powerschool.calls).toBe(0);
  });

  test("POST /classroom/connect returns the OAuth start path, or what is missing", async () => {
    expect(await (await send("/classroom/connect", "POST")).json()).toMatchObject({ url: "/oauth/google/start?account=school" });
    h.auth.configured = false;
    const r = (await (await send("/classroom/connect", "POST")).json()) as { url: string | null; message: string };
    expect(r.url).toBeNull();
    expect(r.message).toContain("Settings → Google");
  });
});

describe("with data", () => {
  beforeEach(async () => {
    h.classroom.state = READY;
    h.classroom.result = classroomData(backlog(T0));
    await h.service.sync("classroom");
  });

  test("GET /assignments filters", async () => {
    const all = await get<SchoolAssignmentList>("/assignments");
    expect(all.total).toBe(18); // open = to do + overdue
    expect((await get<SchoolAssignmentList>("/assignments?status=overdue")).total).toBe(16);
    expect((await get<SchoolAssignmentList>("/assignments?status=todo")).assignments.map((a) => a.id).sort()).toEqual(["next", "nodue"]);
    expect((await get<SchoolAssignmentList>("/assignments?status=done")).assignments.map((a) => a.id)).toEqual(["done"]);
    expect((await get<SchoolAssignmentList>("/assignments?status=all")).total).toBe(19);
    expect((await get<SchoolAssignmentList>("/assignments?status=overdue&course=english")).total).toBe(5);
    expect((await get<SchoolAssignmentList>("/assignments?status=overdue&course=c2")).total).toBe(5);
    expect((await get<SchoolAssignmentList>("/assignments?dueWithinHours=96")).assignments.map((a) => a.id)).toEqual(["next"]);
    expect((await get<SchoolAssignmentList>("/assignments?source=powerschool")).total).toBe(0);
    const limited = await get<SchoolAssignmentList>("/assignments?status=overdue&limit=3");
    expect(limited.total).toBe(16);
    expect(limited.assignments).toHaveLength(3);

    const after = encodeURIComponent(new Date(T0 - 2.5 * DAY_MS).toISOString());
    const windowed = await get<SchoolAssignmentList>(`/assignments?status=overdue&dueAfter=${after}&dueBefore=${T0}`);
    expect(windowed.assignments.map((a) => a.id).sort()).toEqual(["late0", "late1"]);
    const first = windowed.assignments[0]!;
    expect(first).toMatchObject({ source: "classroom", status: "overdue", courseName: expect.any(String), link: expect.stringContaining("classroom.google.com") });
  });

  test("GET /assignments rejects unusable filters with 400 and a reason", async () => {
    for (const [query, reason] of [
      ["status=late", "status must be one of"],
      ["source=canvas", "source must be classroom or powerschool"],
      ["dueAfter=next%20week", "dueAfter / dueBefore"],
      ["dueBefore=nope", "dueAfter / dueBefore"],
      ["dueWithinHours=-2", "dueWithinHours"],
      ["dueWithinHours=soon", "dueWithinHours"],
      ["limit=0", "limit"],
      ["limit=many", "limit"],
    ] as const) {
      const res = await send(`/assignments?${query}`);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain(reason);
    }
  });

  test("POST /sync validates its source and runs the one asked for", async () => {
    expect((await send("/sync", "POST", { source: "canvas" })).status).toBe(400);
    const before = h.classroom.calls;
    const r = (await (await send("/sync", "POST", { source: "classroom" })).json()) as SchoolSyncResult;
    expect(r).toMatchObject({ ok: true, powerschool: "not requested" });
    expect(r.classroom).toContain("synced 3 courses");
    expect(h.classroom.calls).toBe(before + 1);
    expect(r.status.counts.overdue).toBe(16);
    // No body at all means "all".
    expect((await send("/sync", "POST")).status).toBe(200);
    expect(h.classroom.calls).toBe(before + 2);
  });

  test("POST /classroom/disconnect forgets the data", async () => {
    const st = (await (await send("/classroom/disconnect", "POST")).json()) as SchoolStatus;
    expect(st.connected).toBe(false);
    expect(st.counts.overdue).toBe(0);
    expect(h.auth.disconnected).toBe(1);
  });
});

describe("PowerSchool sign-in", () => {
  test("202 when the window opens; 200 with the reason when it cannot", async () => {
    const res = await send("/powerschool/signin", "POST");
    expect(res.status).toBe(202);
    const r = (await res.json()) as SchoolSigninResult;
    expect(r.started).toBe(true);
    expect(r.message).toContain("JARVIS never sees your password");
    await h.service.signinSettled();
    expect(h.powerschool.signins).toBe(1);

    h.powerschool.state = { state: "unavailable", detail: "Google Chrome is not installed on this Mac, so PowerSchool cannot be read.", missing: [], account: null };
    const refused = await send("/powerschool/signin", "POST");
    expect(refused.status).toBe(200);
    expect(await refused.json()).toMatchObject({ started: false, message: "Google Chrome is not installed on this Mac, so PowerSchool cannot be read." });
    expect(h.powerschool.signins).toBe(1);
  });

  test("POST /powerschool/disconnect clears the connected flag", async () => {
    h.settings.set(SCHOOL_KEYS.powerschoolConnected, true);
    expect((await send("/powerschool/disconnect", "POST")).status).toBe(200);
    expect(h.settings.get(SCHOOL_KEYS.powerschoolConnected)).toBe(false);
  });
});

describe("settings and the test message", () => {
  test("PUT /settings applies reminder and portal settings and answers with the status", async () => {
    const res = await send("/settings", "PUT", { reminders: { enabled: false, digestTime: "16:00", leadHours: [48, 1], tag: "📚 HW" }, powerschool: { debugCapture: true, autoRenewSession: true } });
    expect(res.status).toBe(200);
    const st = (await res.json()) as SchoolStatus;
    expect(st.reminders).toMatchObject({ enabled: false, digestTime: "16:00", leadHours: [48, 1], tag: "📚 HW" });
    expect(st.powerschoolSettings).toEqual({ url: "https://oldsaybrookschools.powerschool.com", autoRenewSession: true, debugCapture: true });
  });

  test("PUT /settings rejects bad bodies and unusable portal addresses, changing nothing", async () => {
    for (const bad of ["not json", { reminders: { digestTime: "25:99" } }, { reminders: { leadHours: ["soon"] } }, { reminders: { enabled: "yes" } }, { powerschool: { url: "http://insecure.example" } }, { powerschool: { url: "javascript:alert(1)" } }]) {
      const res = await send("/settings", "PUT", bad);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error.length).toBeGreaterThan(5);
    }
    const st = await get<SchoolStatus>("/status");
    expect(st.reminders).toMatchObject({ enabled: true, digestTime: "15:30", leadHours: [24, 2] });
    expect(st.powerschoolSettings.url).toBe("https://oldsaybrookschools.powerschool.com");
  });

  test("POST /reminders/test goes through the injected sender and reports failures", async () => {
    expect(await (await send("/reminders/test", "POST")).json()).toEqual({ ok: true });
    expect(h.outbox).toHaveLength(1);
    expect(h.outbox[0]!.text.startsWith("🎓 SCHOOL\n")).toBe(true);
    h.net.failSend = "No telegram recipient is paired yet";
    expect(await (await send("/reminders/test", "POST")).json()).toEqual({ ok: false, error: "No telegram recipient is paired yet" });
  });
});
