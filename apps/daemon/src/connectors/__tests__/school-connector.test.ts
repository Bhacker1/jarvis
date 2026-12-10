// The `school` host connector: tool catalogue and risks, the needs_setup status
// with the exact remaining steps, and compact tool output over a SchoolService
// built on fakes (no Google, no browser, no channel).
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
// `./_fixtures` must be the first project import: it pins the DB to :memory: before anything reaches db/client.
import { resultText, toolCtx, toolMap } from "./_fixtures";
import { resetSchool } from "../../school/__tests__/_db";
import { type Harness, READY, T0, backlog, classroomData, harness, ny, work } from "../../school/__tests__/_harness";
import { HOUR_MS } from "../../school/time";

const hostMod = await import("../host");
const { schoolConnectorStatusOf, SCHOOL_REQ } = await import("../host/school");
const { HOST_CONNECTOR_IDS } = await import("../info");
const school = await import("../../school");

const connector = hostMod.schoolConnector;
const tools = () => toolMap(connector.tools({} as never));
const ctx = toolCtx({ kind: "agent", conversationId: "main", turnId: "t1" });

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

describe("school connector", () => {
  test("is registered as a host connector with guidance", () => {
    expect(connector.id).toBe("school");
    expect(hostMod.staticHostConnectors.map((c) => c.id)).toContain("school");
    expect(HOST_CONNECTOR_IDS).toContain("school");
    expect(connector.guidance).toContain("school_overview first");
    expect(connector.guidance).toContain("never ask for their PowerSchool or Google password");
    expect(connector.requirements!.map((r) => [r.key, r.kind, r.optional])).toEqual([
      ["school.classroom", "permission", true],
      ["school.powerschool", "permission", true],
    ]);
    // Nothing here is a secret the owner types in: no password or token requirement exists.
    expect(connector.requirements!.some((r) => r.kind === "secret")).toBe(false);
  });

  test("tool catalogue + risk levels", () => {
    const t = tools();
    expect(Object.keys(t).sort()).toEqual(["school_assignments", "school_classroom_signin", "school_grades", "school_overview", "school_powerschool_signin", "school_sync"]);
    expect(t.school_classroom_signin!.risk).toBe("write");
    expect(t.school_classroom_signin!.description).toContain("VISIBLE Chrome window");
    expect(t.school_overview!.risk).toBe("read");
    expect(t.school_assignments!.risk).toBe("read");
    expect(t.school_grades!.risk).toBe("read");
    expect(t.school_sync!.risk).toBe("write");
    expect(t.school_powerschool_signin!.risk).toBe("write");
    expect(t.school_powerschool_signin!.description).toContain("VISIBLE Chrome window");
  });

  test("status: needs_setup with the exact steps while neither source is connected", async () => {
    const st = await connector.status({} as never);
    expect(st.state).toBe("needs_setup");
    expect(st.missing).toEqual([SCHOOL_REQ.classroom, SCHOOL_REQ.powerschool]);
    expect(st.detail).toBe("Google Classroom: School Google account not connected. Steps: 1. Enable the Classroom API. 2. Connect Google Classroom. | PowerSchool: Not signed in to PowerSchool yet. Steps: 1. Sign in to PowerSchool.");
  });

  test("status: ready as soon as one source works, still naming what the other needs", async () => {
    h.classroom.state = READY;
    const st = await connector.status({} as never);
    expect(st.state).toBe("ready");
    expect(st.missing).toEqual([SCHOOL_REQ.powerschool]);
    expect(st.detail).toContain("Google Classroom: connected (student@school.example)");
    expect(st.detail).toContain("PowerSchool: Not signed in to PowerSchool yet.");

    h.powerschool.state = READY;
    const both = await connector.status({} as never);
    expect(both.state).toBe("ready");
    expect(both.missing).toBeUndefined();
  });

  test("status: unavailable only when nothing can ever work here; trouble keeps its text", async () => {
    const base = await h.service.status();
    const gone = { state: "unavailable" as const, detail: "Not available on this machine.", missing: [] };
    expect(schoolConnectorStatusOf({ ...base, classroom: { ...base.classroom, ...gone }, powerschool: { ...base.powerschool, ...gone } }).state).toBe("unavailable");
    const expired = schoolConnectorStatusOf({ ...base, powerschool: { ...base.powerschool, state: "needs_signin", detail: "PowerSchool session expired.", missing: [] } });
    expect(expired.state).toBe("needs_setup");
    expect(expired.detail).toContain("PowerSchool: PowerSchool session expired.");
  });

  test("the tools say 'not connected' with the steps instead of pretending there is nothing to do", async () => {
    const t = tools();
    const overview = resultText(await t.school_overview!.run(ctx, {}));
    expect(overview).toContain("School Google account not connected.");
    expect(overview).toContain("Connect Google Classroom.");
    expect(overview).not.toContain("Nothing to do");
    const list = resultText(await t.school_assignments!.run(ctx, {}));
    expect(list).toContain("Google Classroom has not synced yet.");
    expect(list).toContain("Steps: 1. Enable the Classroom API. 2. Connect Google Classroom.");
    const ps = resultText(await t.school_assignments!.run(ctx, { source: "powerschool" }));
    expect(ps).toContain("PowerSchool has not synced yet.");
    expect(resultText(await t.school_grades!.run(ctx, {}))).toMatch(/no grades|not connected|not signed in/i);
    const sync = await t.school_sync!.run(ctx, {});
    expect(sync.isError).toBeFalsy();
    expect(resultText(sync)).toContain("Google Classroom: skipped: School Google account not connected.");
    expect(resultText(sync)).toContain("PowerSchool: skipped: Not signed in to PowerSchool yet.");
  });
});

describe("school tools with data", () => {
  beforeEach(async () => {
    h.clock.now = Date.now(); // the text tools format relative to the real clock
    const now = h.clock.now;
    h.classroom.state = READY;
    h.classroom.result = classroomData([...backlog(now), work("soon", now + 5 * HOUR_MS, { title: "Lab Report", courseId: "c2", courseName: "Chemistry" })]);
    await h.service.sync("classroom");
  });

  test("school_overview: counts, overdue by course with links, compact", async () => {
    const r = await tools().school_overview!.run(ctx, {});
    const text = resultText(r);
    expect(r.isError).toBeFalsy();
    expect(text).toContain("16 overdue");
    expect(text).toContain("Lab Report");
    expect(text).toContain("Algebra II");
    expect(text).toContain("https://classroom.google.com/c/");
    expect(text.length).toBeLessThan(6000); // compact: a backlog of 16 must not flood the context
  });

  test("school_assignments: filters, links, and input errors as isError results", async () => {
    const t = tools();
    const overdue = resultText(await t.school_assignments!.run(ctx, { status: "overdue", course: "english" }));
    expect(overdue).toContain("English 10");
    expect(overdue).not.toContain("Chemistry");
    expect(overdue.match(/classroom\.google\.com/g)!.length).toBe(5);

    const soon = resultText(await t.school_assignments!.run(ctx, { due_within_hours: 12 }));
    expect(soon).toContain("Lab Report");
    expect(soon).not.toContain("Unit 5 Test");

    const limited = resultText(await t.school_assignments!.run(ctx, { status: "overdue", limit: 3 }));
    expect(limited.match(/classroom\.google\.com/g)!.length).toBe(3);
    expect(limited).toContain("16"); // …and says how many there are in total

    for (const bad of [{ status: "late" }, { due_after: "next week" }, { limit: 0 }, { source: "canvas" }, { due_within_hours: -1 }]) {
      const r = await t.school_assignments!.run(ctx, bad);
      expect(r.isError).toBe(true);
    }
  });

  test("school_grades: falls back to Classroom and says so; PowerSchool terms once it has synced", async () => {
    const t = tools();
    h.classroom.result = classroomData([work("r1", h.clock.now - HOUR_MS, { submissionState: "RETURNED", assignedGrade: 18, maxPoints: 20, updatedAt: h.clock.now - HOUR_MS })]);
    await h.service.sync("classroom");
    const fallback = resultText(await t.school_grades!.run(ctx, {}));
    expect(fallback).toContain("NOT official term grades");
    expect(fallback).toContain("18/20");

    h.powerschool.state = READY;
    h.powerschool.result = {
      courses: [{ id: "frn1", name: "Algebra II", teacher: "Okafor, Samuel", currentTerm: "Q2" }],
      assignments: [],
      grades: [
        { courseId: "frn1", courseName: "Algebra II", term: "Q1", letter: "B", percent: 84 },
        { courseId: "frn1", courseName: "Algebra II", term: "Q2", letter: "C+", percent: 78 },
      ],
      complete: [],
      warnings: [],
    };
    await h.service.sync("powerschool");
    const official = resultText(await t.school_grades!.run(ctx, {}));
    expect(official).toContain("Algebra II");
    expect(official).toContain("Q2");
    expect(official).toContain("C+ 78%");
    expect(official).not.toContain("NOT official term grades");
  });

  test("school_sync: reports each source and the new counts; a failing source is an error result", async () => {
    const t = tools();
    const ok = await t.school_sync!.run(ctx, { source: "classroom" });
    expect(ok.isError).toBeFalsy();
    expect(resultText(ok)).toContain("Google Classroom: synced 3 courses");
    expect(resultText(ok)).toContain("PowerSchool: not requested");
    expect(resultText(ok)).toMatch(/Now: 3 to do \(1 due within 24 h\), 16 overdue\./);

    h.classroom.result = new Error("boom");
    const failed = await t.school_sync!.run(ctx, { source: "classroom" });
    expect(failed.isError).toBe(true);
    expect(resultText(failed)).toContain("Google Classroom:");
  });

  test("school_powerschool_signin: starts the window through the service, or explains why not", async () => {
    const t = tools();
    const started = await t.school_powerschool_signin!.run(ctx, {});
    expect(started.isError).toBeFalsy();
    expect(resultText(started)).toContain("JARVIS never sees your password");
    await h.service.signinSettled();
    expect(h.powerschool.signins).toBe(1);

    h.powerschool.state = { state: "unavailable", detail: "Google Chrome is not installed on this Mac, so PowerSchool cannot be read.", missing: [], account: null };
    const refused = await t.school_powerschool_signin!.run(ctx, {});
    expect(refused.isError).toBe(true);
    expect(resultText(refused)).toContain("Google Chrome is not installed");
    expect(h.powerschool.signins).toBe(1);
  });

  test("school_classroom_signin: opens the Classroom browser sign-in and switches to browser mode", async () => {
    const t = tools();
    const started = await t.school_classroom_signin!.run(ctx, {});
    expect(started.isError).toBeFalsy();
    expect(resultText(started)).toContain("classroom.google.com");
    expect(resultText(started)).toContain("JARVIS never sees your password");
    await h.service.signinSettled();
    expect(h.classroomWeb.signins).toBe(1);
    expect(h.settings.get("school.classroom.mode")).toBe("browser");
    expect(h.settings.get("school.classroom.browser.connected")).toBe(true);
  });

  test("selfTest reports the same picture", async () => {
    const r = await connector.selfTest!({} as never);
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("Google Classroom");
  });
});

// Keeps the fixture's fixed-date helper in use for a formatting check that does not depend on today.
test("due times in tool text are in the owner's timezone", async () => {
  resetSchool();
  const local = harness();
  school.setSchoolServiceForTests(local.service);
  local.clock.now = T0;
  local.classroom.state = READY;
  local.classroom.result = classroomData([work("essay", ny(2026, 12, 11, 23, 59), { title: "Analytical Essay", courseName: "English 10" })]);
  await local.service.sync("classroom");
  const { assignmentsText } = await import("../../school/format");
  const text = assignmentsText(local.service.assignments({}), T0, "America/New_York");
  expect(text).toContain("Analytical Essay");
  expect(text).toContain("11:59 PM");
  expect(assignmentsText(local.service.assignments({}), T0, "America/Los_Angeles")).toContain("8:59 PM");
});
