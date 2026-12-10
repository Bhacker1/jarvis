// PowerSchool parsers against fixture HTML written to match the standard
// student-portal markup (classic table pages and the newer script-rendered
// score page). Pure: no browser, no database, no clock.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeEntities, parseHtml, tableGrid, tableRows, textOf, byTag } from "../html";
import {
  classifyPortalPage,
  normalizePowerSchool,
  parseGradeText,
  parseGradesHome,
  parsePortalDate,
  parseScoresPage,
  pickCurrentTerm,
  powerschoolAssignmentId,
} from "../powerschool-parse";

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
const ORIGIN = "https://oldsaybrookschools.powerschool.com";

describe("html reader", () => {
  test("decodes entities and survives unclosed cells, comments and scripts", () => {
    expect(decodeEntities("Chemistry &amp; Lab&nbsp;&#8211; A&#x2B;")).toBe("Chemistry & Lab – A+");
    const root = parseHtml("<table><tr><td>a<td>b &lt;c&gt;<tr><td colspan=2>wide</table><script>var x = '</table><td>nope</td>';</script><!-- <td>no</td> -->");
    const rows = tableRows(byTag(root, "table")[0]!);
    expect(rows.map((r) => r.cells.map((c) => c.text))).toEqual([["a", "b <c>"], ["wide"]]);
    expect(byTag(root, "td")).toHaveLength(3); // nothing from the script or the comment
  });

  test("grid honours rowspan and colspan", () => {
    const root = parseHtml("<table><tr><th rowspan=2>Exp</th><th colspan=2>Week</th><th rowspan=2>Course</th></tr><tr><th>M</th><th>T</th></tr><tr><td>1</td><td>.</td><td>A</td><td>English</td></tr></table>");
    const grid = tableGrid(tableRows(byTag(root, "table")[0]!));
    expect(grid[1]!.map((c) => c?.text)).toEqual(["Exp", "M", "T", "Course"]);
    expect(grid[2]![3]!.text).toBe("English");
  });

  test("hidden elements carry no text", () => {
    expect(textOf(parseHtml('<td><span>Tests</span><span class="ng-hide">TE</span><b hidden>x</b><i style="display: none">y</i></td>'))).toBe("Tests");
  });
});

describe("value parsers", () => {
  test("dates: US month first, ISO, two-digit years, garbage", () => {
    expect(parsePortalDate("12/04/2026")).toBe("2026-12-04");
    expect(parsePortalDate("2026-12-04")).toBe("2026-12-04");
    expect(parsePortalDate("1/5/27")).toBe("2027-01-05");
    expect(parsePortalDate("25/12/2026")).toBe("2026-12-25"); // day first when the first number cannot be a month
    expect(parsePortalDate("soon")).toBeNull();
    expect(parsePortalDate("13/40/2026")).toBeNull();
    expect(parsePortalDate(null)).toBeNull();
  });

  test("grade text: letter and percent in any order, placeholders", () => {
    expect(parseGradeText("A- 91")).toEqual({ letter: "A-", percent: 91 });
    expect(parseGradeText("88% B+")).toEqual({ letter: "B+", percent: 88 });
    expect(parseGradeText("95")).toEqual({ letter: null, percent: 95 });
    expect(parseGradeText("P")).toEqual({ letter: "P", percent: null });
    expect(parseGradeText("[ i ]")).toEqual({ letter: null, percent: null });
    expect(parseGradeText("--")).toEqual({ letter: null, percent: null });
    expect(parseGradeText("89.46")).toEqual({ letter: null, percent: 89.46 });
  });
});

describe("classifyPortalPage (session-expired detection)", () => {
  test("a redirect to /public/ or away from the portal means signed out", () => {
    expect(classifyPortalPage(`${ORIGIN}/public/home.html`, "<html></html>", ORIGIN).kind).toBe("signin");
    expect(classifyPortalPage(`${ORIGIN}/`, "", ORIGIN).kind).toBe("signin");
    expect(classifyPortalPage("https://accounts.google.com/o/saml2/idp?idpid=x", "", ORIGIN).kind).toBe("signin");
    expect(classifyPortalPage("not a url", "", ORIGIN).kind).toBe("signin");
  });

  test("the sign-in form served in place of a /guardian/ page means signed out", () => {
    const r = classifyPortalPage(`${ORIGIN}/guardian/home.html`, fixture("signin.html"), ORIGIN);
    expect(r.kind).toBe("signin");
    expect(r.reason).toContain("sign-in form");
  });

  test("signed-in pages are recognised by path", () => {
    expect(classifyPortalPage(`${ORIGIN}/guardian/home.html`, fixture("home-classic.html"), ORIGIN)).toEqual({ kind: "grades", reason: "" });
    expect(classifyPortalPage(`${ORIGIN}/guardian/scores.html?frn=1&fg=Q2`, fixture("scores-classic.html"), ORIGIN).kind).toBe("scores");
    expect(classifyPortalPage(`${ORIGIN}/guardian/termgrades.html`, "<a id=btnLogout>Sign Out</a>", ORIGIN).kind).toBe("other");
  });
});

describe("parseGradesHome", () => {
  const home = parseGradesHome(fixture("home-classic.html"));

  test("finds the Grades and Attendance table by its headers", () => {
    expect(home.recognised).toBe(true);
    expect(home.reason).toBe("");
    expect(home.classes.map((c) => c.name)).toEqual(["English 10 Honors", "Algebra II", "Chemistry & Lab", "AP U.S. History", "Physical Education 10", "Advisory 10"]);
    expect(home.termNames).toEqual(["Q1", "Q2", "E1", "S1", "Q3", "Q4", "E2", "S2", "Y1"]);
  });

  test("reads course, teacher, room, period, term grades and attendance per class", () => {
    const english = home.classes[0]!;
    expect(english).toMatchObject({ key: "frn004348112", name: "English 10 Honors", teacher: "Whitaker, Dana", room: "214", period: "1(A-B)", absences: 1, tardies: 0 });
    expect(english.terms.map((t) => [t.term, t.letter, t.percent])).toEqual([
      ["Q1", "A-", 91],
      ["Q2", "B+", 88],
      ["S1", "A-", 90],
      ["Y1", "A-", 90],
    ]);
    expect(english.terms[1]).toMatchObject({ begDate: "2026-11-05", endDate: "2027-01-22" });
    expect(english.terms[1]!.href).toContain("scores.html?frn=004348112");
    expect(english.terms[1]!.href).toContain("fg=Q2");
    expect(home.classes[1]).toMatchObject({ name: "Algebra II", teacher: "Okafor, Samuel", tardies: 2 });
    expect(home.classes[2]).toMatchObject({ name: "Chemistry & Lab", room: "S-12" });
  });

  test("a term without a grade yet keeps its link but no value; a class without term grades has none", () => {
    const chem = home.classes[2]!;
    expect(chem.terms.find((t) => t.term === "Q2")).toMatchObject({ letter: null, percent: null });
    expect(chem.terms.find((t) => t.term === "Q2")!.href).toContain("fg=Q2");
    expect(home.classes[4]!.terms.map((t) => `${t.term} ${t.letter} ${t.percent}`)).toEqual(["Q1 P 100", "Q2 P 100", "S1 P 100"]);
    const advisory = home.classes[5]!;
    expect(advisory.terms).toEqual([]);
    expect(advisory.key).toBe("ccid_348199"); // no score link → the row id
  });

  test("the attendance-totals row and the GPA table are not classes", () => {
    expect(home.classes.some((c) => /attendance totals|gpa/i.test(c.name))).toBe(false);
  });

  test("a bare table without headers is still read through its score links", () => {
    const bare = parseGradesHome(fixture("home-bare.html"));
    expect(bare.recognised).toBe(true);
    expect(bare.classes.map((c) => [c.name, c.teacher])).toEqual([
      ["World Language: Spanish III", "Vega, Hugo"],
      ["Studio Art", "Park, Noor"],
    ]);
    expect(bare.classes[0]!.terms.map((t) => [t.term, t.letter, t.percent])).toEqual([
      ["Q1", "A", 93],
      ["Q2", "B+", 89],
    ]);
    expect(bare.termNames).toEqual(["Q1", "Q2"]);
  });

  test("an unknown layout is reported, never silently empty", () => {
    const unknown = parseGradesHome(fixture("home-unknown-layout.html"));
    expect(unknown.recognised).toBe(false);
    expect(unknown.classes).toEqual([]);
    expect(unknown.reason).toContain("no table");
    expect(parseGradesHome("").recognised).toBe(false);
    expect(parseGradesHome(fixture("signin.html")).recognised).toBe(false);
  });
});

describe("pickCurrentTerm", () => {
  const english = parseGradesHome(fixture("home-classic.html")).classes[0]!;

  test("the narrowest term whose window contains today wins (Q2 over S1 and Y1)", () => {
    expect(pickCurrentTerm(english, "2026-12-10")!.term).toBe("Q2");
    expect(pickCurrentTerm(english, "2026-09-15")!.term).toBe("Q1");
  });

  test("between terms: the one that ended most recently; before the year: the first to start", () => {
    expect(pickCurrentTerm(english, "2027-07-01")!.term).toBe("Y1");
    expect(pickCurrentTerm(english, "2027-01-23")!.term).toBe("Y1"); // Y1 still runs
    expect(pickCurrentTerm(english, "2026-08-01")!.term).toBe("Q1");
  });

  test("without dates: the right-most graded term; without links: none", () => {
    const noDates = { ...english, terms: english.terms.map((t) => ({ ...t, begDate: null, endDate: null })) };
    expect(pickCurrentTerm(noDates, "2026-12-10")!.term).toBe("Y1");
    expect(pickCurrentTerm({ ...english, terms: [] }, "2026-12-10")).toBeNull();
  });
});

describe("parseScoresPage", () => {
  test("classic markup: summary, rows, flag columns by icon", () => {
    const p = parseScoresPage(fixture("scores-classic.html"));
    expect(p.recognised).toBe(true);
    expect(p).toMatchObject({ course: "English 10 Honors", teacher: "Whitaker, Dana", expression: "1(A-B)", finalLetter: "B+", finalPercent: 88 });
    expect(p.assignments).toHaveLength(7);
    expect(p.assignments[0]).toEqual({
      dueDate: "2026-12-08",
      category: "Homework",
      name: "Ch. 7 Vocabulary & Notes",
      scoreText: null,
      earned: null,
      possible: 10,
      percent: null,
      letter: null,
      missing: false,
      late: false,
      collected: false,
      exempt: false,
    });
    expect(p.assignments[1]).toMatchObject({ name: "Of Mice and Men: Analytical Essay", scoreText: "0/100", earned: 0, possible: 100, percent: 0, letter: "F", missing: true, late: false });
    expect(p.assignments[2]).toMatchObject({ name: "Ch. 6 Reading Questions", scoreText: "8/10", percent: 80, letter: "B-", collected: true, late: true, missing: false });
    expect(p.assignments[4]).toMatchObject({ scoreText: "9.5/10", earned: 9.5, percent: 95 });
    expect(p.assignments[5]).toMatchObject({ name: "Socratic Seminar", scoreText: null, exempt: true, collected: false });
  });

  test("the legend table is not mistaken for assignments", () => {
    const p = parseScoresPage(fixture("scores-classic.html"));
    expect(p.assignments.some((a) => /collected|legend/i.test(a.name))).toBe(false);
  });

  test("modern markup: flags are the icons that are not hidden; description rows are skipped", () => {
    const p = parseScoresPage(fixture("scores-modern.html"));
    expect(p.recognised).toBe(true);
    expect(p).toMatchObject({ course: "Algebra II", finalLetter: "C+", finalPercent: 78 });
    expect(p.assignments.map((a) => [a.dueDate, a.category, a.name, a.scoreText])).toEqual([
      ["2026-12-10", "Tests", "Unit 5 Test: Polynomials", null],
      ["2026-12-04", "Quizzes", "Unit 5 Quiz", "7.5/10"],
      ["2026-12-02", "Homework", "5.3 Factoring Practice", "0/10"],
      ["2026-11-24", "Homework", "5.1 Polynomial Operations", "10/10"],
    ]);
    const flags = (i: number) => ({ missing: p.assignments[i]!.missing, late: p.assignments[i]!.late, collected: p.assignments[i]!.collected, exempt: p.assignments[i]!.exempt });
    expect(flags(0)).toEqual({ missing: false, late: false, collected: false, exempt: false });
    expect(flags(1)).toEqual({ missing: false, late: true, collected: false, exempt: false });
    expect(flags(2)).toEqual({ missing: true, late: false, collected: false, exempt: false });
    expect(flags(3)).toEqual({ missing: false, late: false, collected: true, exempt: false });
    expect(p.assignments[1]).toMatchObject({ percent: 75, letter: "C" });
  });

  test("a page without an assignments table is not recognised; an empty table is", () => {
    expect(parseScoresPage(fixture("home-classic.html")).recognised).toBe(false);
    expect(parseScoresPage("<p>Loading</p>").recognised).toBe(false);
    const empty = parseScoresPage('<table><tr><th>Due Date</th><th>Category</th><th>Assignment</th><th>Score</th></tr><tr><td colspan="4">No assignments found.</td></tr></table>');
    expect(empty.recognised).toBe(true);
    expect(empty.assignments).toEqual([]);
  });
});

describe("normalizePowerSchool", () => {
  const home = parseGradesHome(fixture("home-classic.html"));
  const dayStart = (iso: string) => Date.parse(`${iso}T05:00:00Z`); // midnight in New York (EST)
  const out = normalizePowerSchool(
    home,
    [
      { classKey: "frn004348112", term: "Q2", page: parseScoresPage(fixture("scores-classic.html")) },
      { classKey: "frn004348127", term: "Q2", page: parseScoresPage(fixture("scores-modern.html")) },
      { classKey: "nope", term: "Q2", page: parseScoresPage(fixture("scores-modern.html")) },
    ],
    "2026-12-10",
    dayStart,
  );

  test("courses carry the current term and attendance; grades cover every term cell", () => {
    expect(out.courses).toHaveLength(6);
    expect(out.courses[0]).toMatchObject({ id: "frn004348112", name: "English 10 Honors", teacher: "Whitaker, Dana", period: "1(A-B)", currentTerm: "Q2", absences: 1, tardies: 0 });
    expect(out.courses[5]).toMatchObject({ name: "Advisory 10", currentTerm: null });
    expect(out.grades.filter((g) => g.courseId === "frn004348112").map((g) => `${g.term} ${g.letter} ${g.percent}`)).toEqual(["Q1 A- 91", "Q2 B+ 88", "S1 A- 90", "Y1 A- 90"]);
    expect(out.grades.find((g) => g.courseId === "frn004348140" && g.term === "Q2")).toMatchObject({ letter: null, percent: null });
  });

  test("score rows become date-only assignments; unknown classes are dropped; complete slices are per course + term", () => {
    expect(out.assignments).toHaveLength(11);
    expect(out.complete).toEqual([
      { courseId: "frn004348112", term: "Q2" },
      { courseId: "frn004348127", term: "Q2" },
    ]);
    const essay = out.assignments.find((a) => a.title.startsWith("Of Mice and Men"))!;
    expect(essay).toMatchObject({
      courseId: "frn004348112",
      courseName: "English 10 Honors",
      dueAt: Date.parse("2026-12-04T05:00:00Z"),
      dueDateOnly: true,
      link: null,
      maxPoints: 100,
      assignedGrade: 0,
      missing: true,
      scoreText: "0/100",
      percent: 0,
      letter: "F",
      category: "Essays",
      term: "Q2",
    });
  });

  test("ids are stable across syncs and distinct for look-alike rows", () => {
    const ids = out.assignments.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length); // the two "Vocabulary Quiz #4" rows differ by ordinal
    const again = normalizePowerSchool(home, [{ classKey: "frn004348112", term: "Q2", page: parseScoresPage(fixture("scores-classic.html")) }], "2026-12-11", dayStart);
    expect(again.assignments.map((a) => a.id)).toEqual(ids.slice(0, 7));
    expect(powerschoolAssignmentId("c", "Q2", { dueDate: "2026-12-04", category: "Quizzes", name: "Quiz" }, 0)).toMatch(/^ps_[0-9a-f]{20}$/);
    expect(powerschoolAssignmentId("c", "Q2", { dueDate: "2026-12-04", category: "Quizzes", name: "Quiz" }, 0)).not.toBe(powerschoolAssignmentId("c", "Q3", { dueDate: "2026-12-04", category: "Quizzes", name: "Quiz" }, 0));
  });
});

describe("real-portal quirks (Old Saybrook, Dec 2026)", () => {
  test("a stray quoted attribute on a script tag does not swallow the page", () => {
    const html = `<script src="/a.js" type="module" crossorigin="anonymous" "=""></script>
<table class="linkDescList grid"><tbody>
<tr><th>Exp</th><th>Course</th><th>Q2</th></tr>
<tr><td>1(P)</td><td>Psychology&nbsp;<br><a href="mailto:x@y.org">Email Roarick, Megan</a></td>
<td><a href="scores.html?frn=1&amp;begdate=10/29/2026&amp;enddate=01/13/2027&amp;fg=Q2">88<br>88</a></td></tr>
</tbody></table>`;
    const r = parseGradesHome(html);
    expect(r.recognised).toBe(true);
    expect(r.classes.map((c) => c.name)).toEqual(["Psychology"]);
  });
  test("'Not available' placeholder cells carry no grade", () => {
    expect(parseGradeText("[ i ] Not available")).toEqual({ letter: null, percent: null });
    expect(parseGradeText("A- 91")).toEqual({ letter: "A-", percent: 91 });
  });
});
