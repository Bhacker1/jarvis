// The Classroom To-do parser against SYNTHETIC fixtures that imitate the
// rendered DOM (obfuscated class names, base64 ids in /c/…/a/… links, due
// texts relative to today). Real Classroom markup is not in the repo; tune
// against debug captures (docs/SCHOOL.md → Google Classroom in browser mode).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assignmentId, classifyClassroomPage, decodeClassroomId, normalizeClassroomWeb, parseDueText, parseTodoPage } from "../classroom-web-parse";
import { zonedEpoch } from "../time";

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
const TZ = "America/New_York";
const ny = (y: number, m: number, d: number, h = 23, min = 59) => zonedEpoch(y, m, d, h, min, TZ);
/** Thursday 10 December 2026, 10:00 in New York. */
const T0 = ny(2026, 12, 10, 10, 0);
const TODO = "https://classroom.google.com/u/0/a/not-turned-in/all";

describe("ids", () => {
  test("base64 URL ids decode to the API's decimal ids", () => {
    expect(decodeClassroomId("NTI4MDY3NzY0MTU3")).toBe("528067764157");
    expect(decodeClassroomId("NzAxMjM0NTY3ODkw")).toBe("701234567890");
    expect(decodeClassroomId("AAAA")).toBeNull();
    expect(decodeClassroomId("abcdefgh")).toBeNull();
    expect(assignmentId("NTI4MDY3NzY0MTU3", "NzAxMjM0NTY3ODkw")).toBe("701234567890");
    // Not an encoded number: fall back to a stable course:item key.
    expect(assignmentId("abcdefgh", "zzzzzzzz")).toBe("abcdefgh:zzzzzzzz");
  });
});

describe("due text", () => {
  const due = (text: string, dir: "future" | "past" | "nearest" = "future", now = T0) => parseDueText(text, now, TZ, dir);

  test("relative days, with and without a time", () => {
    expect(due("Due today")).toEqual({ dueAt: ny(2026, 12, 10), dateOnly: true });
    expect(due("Due today, 11:59 PM")).toEqual({ dueAt: ny(2026, 12, 10, 23, 59), dateOnly: false });
    expect(due("Due Tomorrow")).toEqual({ dueAt: ny(2026, 12, 11), dateOnly: true });
    expect(due("due tomorrow at 8 AM")).toEqual({ dueAt: ny(2026, 12, 11, 8, 0), dateOnly: false });
    expect(due("Due yesterday, 3:00 PM", "past")).toEqual({ dueAt: ny(2026, 12, 9, 15, 0), dateOnly: false });
    expect(due("Due 11:59 PM")).toEqual({ dueAt: ny(2026, 12, 10, 23, 59), dateOnly: false });
    expect(due("Due today 12:00 AM")?.dueAt).toBe(ny(2026, 12, 10, 0, 0));
    expect(due("Due today 12:30 PM")?.dueAt).toBe(ny(2026, 12, 10, 12, 30));
  });

  test("weekday names point forward on upcoming lists and backward on the Missing list", () => {
    expect(due("Due Friday")?.dueAt).toBe(ny(2026, 12, 11));
    expect(due("Due Monday")?.dueAt).toBe(ny(2026, 12, 14));
    expect(due("Due Mon, 11:59 PM")?.dueAt).toBe(ny(2026, 12, 14, 23, 59));
    expect(due("Due Monday", "past")?.dueAt).toBe(ny(2026, 12, 7));
    expect(due("Due Thursday")?.dueAt).toBe(ny(2026, 12, 10)); // today's weekday = today
  });

  test("month and day, optional year and time; other common orders", () => {
    expect(due("Due Dec 12")).toEqual({ dueAt: ny(2026, 12, 12), dateOnly: true });
    expect(due("Due Dec 12, 2026")).toEqual({ dueAt: ny(2026, 12, 12), dateOnly: true });
    expect(due("Due Dec 12, 2027 11:59 PM")).toEqual({ dueAt: ny(2027, 12, 12, 23, 59), dateOnly: false });
    expect(due("Due December 12 at 9:30 am")?.dueAt).toBe(ny(2026, 12, 12, 9, 30));
    expect(due("Due Fri, Dec 11")?.dueAt).toBe(ny(2026, 12, 11));
    expect(due("Dec 12")?.dueAt).toBe(ny(2026, 12, 12));
    expect(due("12 Dec")?.dueAt).toBe(ny(2026, 12, 12));
    expect(due("Due 12/18")?.dueAt).toBe(ny(2026, 12, 18));
    expect(due("Due 12/18/2026 23:59")?.dueAt).toBe(ny(2026, 12, 18, 23, 59));
    expect(due("Due Dec 12, 4:00 PM")?.dueAt).toBe(ny(2026, 12, 12, 16, 0));
  });

  test("year rollover: December → January and back", () => {
    // Seen on 10 Dec 2026: a January date on an upcoming list is next year.
    expect(due("Due Jan 5")?.dueAt).toBe(ny(2027, 1, 5));
    expect(due("Due Jun 12")?.dueAt).toBe(ny(2027, 6, 12));
    // Seen on 4 Jan 2027: a December date on the Missing list is last year.
    const jan4 = ny(2027, 1, 4, 9, 0);
    expect(due("Due Dec 28", "past", jan4)?.dueAt).toBe(ny(2026, 12, 28));
    expect(due("Due Dec 28", "nearest", jan4)?.dueAt).toBe(ny(2026, 12, 28));
    expect(due("Due Jan 2", "past", jan4)?.dueAt).toBe(ny(2027, 1, 2));
    expect(due("Due Friday", "past", jan4)?.dueAt).toBe(ny(2027, 1, 1));
  });

  test("no due date, and texts that are not due texts", () => {
    expect(due("No due date")).toEqual({ dueAt: null, dateOnly: false });
    for (const t of ["Essay draft", "Chemistry", "December 12 essay", "Monday motivation", "Due month end", "Due Feb 30", "Due today 13:75", "Due 25:00", "", "Turned in"]) {
      expect(due(t)).toBeNull();
    }
  });
});

describe("page classification", () => {
  test("anything off classroom.google.com is a sign-in page or a challenge (decided by URL alone)", () => {
    expect(classifyClassroomPage("https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fclassroom.google.com").kind).toBe("signin");
    expect(classifyClassroomPage("https://accounts.google.com/AccountChooser").kind).toBe("signin");
    expect(classifyClassroomPage("https://sso.school.example/adfs/ls/?SAMLRequest=x").kind).toBe("signin");
    expect(classifyClassroomPage("http://classroom.google.com/u/0/a/not-turned-in/all").kind).toBe("signin");
    for (const u of ["https://accounts.google.com/v3/signin/challenge/pwd", "https://accounts.google.com/signin/v2/challenge/selection", "https://www.google.com/sorry/index?continue=x", "https://accounts.google.com/speedbump/idvreenable"]) {
      expect(classifyClassroomPage(u).kind).toBe("challenge");
    }
  });

  test("on Classroom itself: signed-out landing page, challenge text, To-do page", () => {
    expect(classifyClassroomPage("https://classroom.google.com/", fixture("classroom-signed-out.html"))).toMatchObject({ kind: "signin", reason: "Classroom showed its signed-out page" });
    expect(classifyClassroomPage("https://classroom.google.com/u/0/a/not-turned-in/all", fixture("classroom-challenge.html")).kind).toBe("challenge");
    expect(classifyClassroomPage(TODO, fixture("classroom-assigned.html"))).toEqual({ kind: "todo", reason: "" });
    expect(classifyClassroomPage("https://classroom.google.com/u/0/h", fixture("classroom-assigned.html")).kind).toBe("other");
  });
});

describe("To-do pages", () => {
  test("Assigned: titles, drawer course names, due texts split across elements, sections", () => {
    const p = parseTodoPage(fixture("classroom-assigned.html"), "assigned", T0, TZ);
    expect(p).toMatchObject({ list: "assigned", recognised: true, reason: "", emptyState: false, account: "sam.student@school.example" });
    expect(p.courses).toEqual([
      { id: "528067764157", name: "Algebra II" },
      { id: "612345678901", name: "English 10" },
      { id: "634500012345", name: "Chemistry" },
    ]);
    const byTitle = Object.fromEntries(p.items.map((i) => [i.title, i]));
    expect(Object.keys(byTitle).sort()).toEqual(["Draft essay outline", "Essay draft", "Lab report: titration", "Quiz corrections", "Reading log (winter break)", "Safety contract", "Unit 5 problem set"]);
    expect(byTitle["Unit 5 problem set"]).toEqual({
      id: "701234567890",
      courseId: "528067764157",
      courseName: "Algebra II",
      title: "Unit 5 problem set",
      link: "https://classroom.google.com/c/NTI4MDY3NzY0MTU3/a/NzAxMjM0NTY3ODkw/details",
      list: "assigned",
      dueText: "Due today, 11:59 PM",
      dueAt: ny(2026, 12, 10, 23, 59),
      dueDateOnly: false,
      missing: false,
      late: false,
      submissionState: "NEW",
      assignedGrade: null,
      maxPoints: null,
    });
    expect(byTitle["Essay draft"]).toMatchObject({ courseName: "English 10", dueText: "Due Tomorrow", dueAt: ny(2026, 12, 11), dueDateOnly: true });
    expect(byTitle["Lab report: titration"]).toMatchObject({ courseName: "Chemistry", dueAt: ny(2026, 12, 14), dueDateOnly: true });
    expect(byTitle["Quiz corrections"]).toMatchObject({ dueText: "Due Dec 18 8:00 AM", dueAt: ny(2026, 12, 18, 8, 0), dueDateOnly: false });
    expect(byTitle["Reading log (winter break)"]).toMatchObject({ dueAt: ny(2027, 1, 5), dueDateOnly: true });
    // Under the "No due date" heading, with and without the item repeating it; a title starting with a status word stays a title.
    expect(byTitle["Safety contract"]).toMatchObject({ courseName: "Chemistry", dueAt: null, dueText: null });
    expect(byTitle["Draft essay outline"]).toMatchObject({ courseName: "English 10", dueAt: null, dueText: "No due date" });
    // Two links to the same item (title + "open") count once.
    expect(p.items).toHaveLength(7);
  });

  test("Missing: every item is missing; weekday names and yearless dates point backward", () => {
    const p = parseTodoPage(fixture("classroom-missing.html"), "missing", T0, TZ);
    expect(p.recognised).toBe(true);
    expect(p.account).toBe("sam.student@school.example");
    const byTitle = Object.fromEntries(p.items.map((i) => [i.title, i]));
    expect(p.items.every((i) => i.missing && i.submissionState === "NEW")).toBe(true);
    expect(byTitle["Worksheet 4.2"]).toMatchObject({ courseId: "528067764157", courseName: "Algebra II", dueAt: ny(2026, 12, 7), link: "https://classroom.google.com/c/NTI4MDY3NzY0MTU3/a/NzAyMDAwMDAwMDAx/details" });
    expect(byTitle["Vocabulary quiz"]).toMatchObject({ courseName: "English 10", dueAt: ny(2026, 12, 9, 15, 0) });
    expect(byTitle["Periodic table poster"]).toMatchObject({ dueAt: ny(2026, 11, 30, 15, 0) });
    expect(byTitle["Chapter 3 review"]).toMatchObject({ dueAt: ny(2026, 12, 3) });
  });

  test("Done: turned in / graded / late; a turned-in date is not taken for the due date", () => {
    const p = parseTodoPage(fixture("classroom-done.html"), "done", T0, TZ);
    const byTitle = Object.fromEntries(p.items.map((i) => [i.title, i]));
    expect(byTitle["Chapter 3 review"]).toMatchObject({ submissionState: "TURNED_IN", late: true, missing: false, dueAt: null });
    expect(byTitle["Poetry response"]).toMatchObject({ submissionState: "RETURNED", assignedGrade: 95, maxPoints: 100, late: false });
    expect(byTitle["Density lab"]).toMatchObject({ submissionState: "TURNED_IN", dueText: "Due Dec 4", dueAt: ny(2026, 12, 4) });
    expect(byTitle["Late work policy"]).toMatchObject({ submissionState: "TURNED_IN", late: true, courseName: "Chemistry" });
  });

  test("an empty list that says so is recognised", () => {
    const p = parseTodoPage(fixture("classroom-missing-empty.html"), "missing", T0, TZ);
    expect(p).toMatchObject({ recognised: true, emptyState: true, items: [], courses: [] });
  });

  test("an empty list without words or navigation is not recognised (actionable reason)", () => {
    const p = parseTodoPage(fixture("classroom-unknown.html"), "assigned", T0, TZ);
    expect(p.recognised).toBe(false);
    expect(p.reason).toContain("no assignment links");
    expect(parseTodoPage("", "assigned", T0, TZ).recognised).toBe(false);
    expect(parseTodoPage(fixture("classroom-signed-out.html"), "assigned", T0, TZ).recognised).toBe(false);
  });

  test("without a drawer the course is whichever label repeats (course before title here)", () => {
    const card = (c: string, i: string, course: string, title: string, dueText: string) =>
      `<div role="listitem" class="k9"><a href="/u/0/c/${c}/a/${i}"><span class="q1">${course}</span><span class="q2">${title}</span><span class="q3">${dueText}</span></a></div>`;
    const html = `<div>${card("Y291cnNlQQ", "aXRlbTE", "Biology", "Cell diagram", "Due Friday")}${card("Y291cnNlQQ", "aXRlbTI", "Biology", "Lab safety quiz", "Due Monday")}${card("Y291cnNlQg", "aXRlbTM", "Spanish", "Vocab list", "Due Dec 15")}${card("Y291cnNlQg", "aXRlbTQ", "Spanish", "Oral practice", "No due date")}</div>`;
    const p = parseTodoPage(html, "assigned", T0, TZ);
    expect(p.items.map((i) => [i.courseName, i.title])).toEqual([
      ["Biology", "Cell diagram"],
      ["Biology", "Lab safety quiz"],
      ["Spanish", "Vocab list"],
      ["Spanish", "Oral practice"],
    ]);
    // Not base64 numbers: ids fall back to course:item and links keep the URL form.
    expect(p.items[0]).toMatchObject({ id: "Y291cnNlQQ:aXRlbTE", courseId: "Y291cnNlQQ", link: "https://classroom.google.com/c/Y291cnNlQQ/a/aXRlbTE/details" });
  });
});

describe("normalisation", () => {
  test("lists merge: Done wins over Missing but keeps the due date the Missing list showed", () => {
    const pages = [
      parseTodoPage(fixture("classroom-assigned.html"), "assigned", T0, TZ),
      parseTodoPage(fixture("classroom-missing.html"), "missing", T0, TZ),
      parseTodoPage(fixture("classroom-done.html"), "done", T0, TZ),
    ];
    const out = normalizeClassroomWeb(pages);
    expect(out.courses.map((c) => [c.id, c.name, c.link])).toEqual([
      ["528067764157", "Algebra II", "https://classroom.google.com/c/NTI4MDY3NzY0MTU3"],
      ["612345678901", "English 10", "https://classroom.google.com/c/NjEyMzQ1Njc4OTAx"],
      ["634500012345", "Chemistry", "https://classroom.google.com/c/NjM0NTAwMDEyMzQ1"],
    ]);
    expect(out.assignments).toHaveLength(7 + 3 + 4);
    const ch3 = out.assignments.find((a) => a.title === "Chapter 3 review")!;
    expect(ch3).toMatchObject({ id: "703000000001", submissionState: "TURNED_IN", late: true, missing: false, dueAt: ny(2026, 12, 3), dueDateOnly: true });
    const ws = out.assignments.find((a) => a.title === "Worksheet 4.2")!;
    expect(ws).toMatchObject({ missing: true, submissionState: "NEW", description: null, workType: null, scoreText: null });
    expect(out.assignments.find((a) => a.title === "Unit 5 problem set")).not.toHaveProperty("dueDateOnly");
  });
});
