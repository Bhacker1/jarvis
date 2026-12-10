// PowerSchool student-portal parsers. Pure functions: an HTML string in, typed
// objects out — no browser, no network, no clock (today is passed in). They are
// written against PowerSchool's standard markup (the "Grades and Attendance"
// quick-lookup table and the "Class Score Detail" page) but locate everything
// by header text and link shape, never by position, because districts restyle
// the portal. The real markup of a given district is only known once the owner
// has signed in; `recognised: false` is how a mismatch surfaces
// (docs/SCHOOL.md → "HTML debug capture").
import { createHash } from "node:crypto";
import { byTag, findAll, type HtmlNode, isHidden, parseHtml, type TableCell, tableGrid, tableRows, textOf } from "./html";
import type { NormalizedAssignment, NormalizedGrade, SchoolCourse } from "./types";

// ---------------------------------------------------------------------------
// small value parsers
// ---------------------------------------------------------------------------

/** "10/01/2025" (US month first; a first number above 12 flips it) or "2025-10-01" → "2025-10-01". */
export function parsePortalDate(s: string | null | undefined): string | null {
  if (!s) return null;
  const t = s.trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(t);
  if (m) return iso(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})/.exec(t);
  if (!m) return null;
  let month = Number(m[1]);
  let day = Number(m[2]);
  let year = Number(m[3]);
  if (year < 100) year += 2000;
  if (month > 12 && day <= 12) [month, day] = [day, month];
  return iso(year, month, day);
}

function iso(y: number, m: number, d: number): string | null {
  if (!(y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** "A 95", "B+ 88%", "95", "P", "[ i ]", "--" → letter + percent (either may be null). */
export function parseGradeText(text: string): { letter: string | null; percent: number | null } {
  const clean = text.replace(/\[[^\]]*\]/g, " ").replace(/ /g, " ").trim();
  let letter: string | null = null;
  let percent: number | null = null;
  // Placeholder cells ("[ i ] Not available", "Not graded") carry no grade.
  if (/^not\b/i.test(clean) || /\bnot (available|graded|posted)\b/i.test(clean)) return { letter, percent };
  for (const tok of clean.split(/\s+/)) {
    if (!tok || /^-+$/.test(tok)) continue;
    if (percent === null && /^\d{1,3}(\.\d+)?%?$/.test(tok)) percent = Number(tok.replace("%", ""));
    else if (letter === null && /^[A-Za-z][A-Za-z]{0,2}[+-]?$/.test(tok)) letter = tok;
  }
  return { letter, percent };
}

const intOrNull = (s: string): number | null => (/^\d+$/.test(s.trim()) ? Number(s.trim()) : null);

/** A header cell's label: its text, or the alt/title of an icon inside it (classic flag columns are images). */
function headerLabel(cell: TableCell | undefined): string {
  if (!cell) return "";
  if (cell.text) return cell.text;
  for (const n of findAll(cell.node, () => true)) {
    const v = n.attrs.alt || n.attrs.title || n.attrs["aria-label"];
    if (v) return v.trim();
  }
  return (cell.node.attrs.title || cell.node.attrs["aria-label"] || "").trim();
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9%]+/g, " ").trim();

function links(node: HtmlNode): HtmlNode[] {
  return byTag(node, "a").filter((a) => typeof a.attrs.href === "string");
}

function queryOf(href: string): URLSearchParams {
  const q = href.indexOf("?");
  return new URLSearchParams(q < 0 ? "" : href.slice(q + 1).split("#")[0]);
}

// ---------------------------------------------------------------------------
// page classification (session-expired detection)
// ---------------------------------------------------------------------------

export type PortalPageKind = "signin" | "grades" | "scores" | "other";

/**
 * What did the browser end up on? A signed-out portal answers a /guardian/ URL
 * by redirecting to /public/ (or to the identity provider) or by serving the
 * sign-in form in place, so both the final URL and the markup are checked.
 */
export function classifyPortalPage(url: string, html: string, origin: string): { kind: PortalPageKind; reason: string } {
  let u: URL | null = null;
  try {
    u = new URL(url);
  } catch {
    /* fall through */
  }
  if (!u || u.origin !== origin) return { kind: "signin", reason: "the browser was sent away from the portal (to the sign-in provider)" };
  if (/^\/public\//i.test(u.pathname) || u.pathname === "/") return { kind: "signin", reason: "the portal showed its public sign-in page" };
  const loginForm = /<form[^>]+(id|name)\s*=\s*["']?LoginForm/i.test(html) || /<input[^>]+(name\s*=\s*["']?(pw|account)["'\s>]|id\s*=\s*["']?field(Password|Account))/i.test(html);
  const samlButton = /(id|class|href|action)\s*=\s*["'][^"']*saml[^"']*["']/i.test(html) && /sign\s*in/i.test(html);
  const signedInMarker = /scores\.html\?|id\s*=\s*["']?(quickLookup|btnLogout|userName)|logout/i.test(html);
  if ((loginForm || samlButton) && !signedInMarker) return { kind: "signin", reason: "the portal showed a sign-in form" };
  if (/\/guardian\/scores/i.test(u.pathname)) return { kind: "scores", reason: "" };
  if (/\/guardian\/home/i.test(u.pathname)) return { kind: "grades", reason: "" };
  return { kind: "other", reason: "" };
}

// ---------------------------------------------------------------------------
// Grades and Attendance (home.html)
// ---------------------------------------------------------------------------

export interface PsTermCell {
  term: string;
  letter: string | null;
  percent: number | null;
  /** Score-detail link as written in the page (relative), or null when the cell has none. */
  href: string | null;
  /** Term window from the link, ISO dates. */
  begDate: string | null;
  endDate: string | null;
}

export interface PsClass {
  /** Stable id of the class row: the `frn` of its score links, else its row id, else a slug of name + period. */
  key: string;
  name: string;
  teacher: string | null;
  period: string | null;
  room: string | null;
  terms: PsTermCell[];
  absences: number | null;
  tardies: number | null;
}

export interface PsHome {
  /** The Grades and Attendance table was found. */
  recognised: boolean;
  /** Why not, for the status line. */
  reason: string;
  classes: PsClass[];
  /** Term column labels in page order (Q1, Q2, S1, …). */
  termNames: string[];
}

const NOT_A_TERM = new Set(["exp", "course", "absences", "tardies", "last week", "this week", "m", "t", "w", "h", "f", "s", "u", "attendance", "teacher", "room", ""]);
const isScoreLink = (href: string) => /scores\.html\?/i.test(href);

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
}

/** Course cell: "English 10<br><a …teacherinfo…></a> <a href="mailto:…">Email Smith, John</a> - Rm: 204". */
function parseCourseCell(cell: TableCell): { name: string; teacher: string | null; room: string | null } {
  // The course name is everything before the first line break or link.
  let name = "";
  let stop = false;
  const visit = (n: HtmlNode | string) => {
    if (stop) return;
    if (typeof n === "string") {
      name += n;
      return;
    }
    if (n.tag === "br" || n.tag === "a" || n.tag === "button") {
      if (name.replace(/&nbsp;|\s/g, "")) stop = true;
      return;
    }
    if (isHidden(n)) return;
    for (const c of n.children) visit(c);
  };
  for (const c of cell.node.children) visit(c);
  name = textOf({ tag: "x", attrs: {}, children: [name], parent: null });
  if (!name) name = cell.text;

  let teacher: string | null = null;
  for (const a of links(cell.node)) {
    const href = a.attrs.href ?? "";
    const label = textOf(a) || a.attrs.title || "";
    if (/^mailto:/i.test(href)) {
      teacher = label.replace(/^e-?mail\s+/i, "").trim() || null;
      if (teacher) break;
    } else if (/teacherinfo/i.test(href) && !teacher) {
      teacher = (a.attrs.title || label).replace(/^details about\s+/i, "").trim() || null;
    }
  }
  const room = /\bRm:?\s*([A-Za-z0-9][A-Za-z0-9 .\-]*)$/i.exec(cell.text)?.[1]?.trim() ?? null;
  return { name: name.replace(/\s*-\s*$/, "").trim(), teacher, room };
}

/** Parse the "Grades and Attendance" quick-lookup table. */
export function parseGradesHome(html: string): PsHome {
  const root = parseHtml(html);
  type Candidate = { rows: ReturnType<typeof tableRows>; grid: ReturnType<typeof tableGrid>; score: number; headerRow: number };
  let best: Candidate | null = null;
  for (const table of byTag(root, "table")) {
    const rows = tableRows(table);
    if (rows.length < 2) continue;
    const grid = tableGrid(rows);
    // Header rows: leading rows made of <th> cells (classic markup uses two of them).
    let headerRow = -1;
    for (let r = 0; r < rows.length && r < 4; r++) {
      if (rows[r]!.cells.length && rows[r]!.cells.every((c) => c.header)) headerRow = r;
      else break;
    }
    const labels = headerRow >= 0 ? (grid[headerRow] ?? []).map((c) => norm(headerLabel(c))) : [];
    const scoreLinks = rows.some((row) => links(row.node).some((a) => isScoreLink(a.attrs.href!)));
    const score = (labels.includes("course") ? 2 : 0) + (labels.includes("exp") ? 1 : 0) + (labels.includes("absences") ? 1 : 0) + (scoreLinks ? 2 : 0);
    if (score >= 2 && (!best || score > best.score)) best = { rows, grid, score, headerRow };
  }
  if (!best) return { recognised: false, reason: "no table with a Course column or score links was found", classes: [], termNames: [] };

  const { rows, grid, headerRow } = best;
  const labels = headerRow >= 0 ? (grid[headerRow] ?? []).map((c) => headerLabel(c)) : [];
  const col = (name: string) => labels.findIndex((l) => norm(l) === name);
  const courseCol = col("course");
  const expCol = col("exp");
  const absCol = col("absences");
  const tarCol = col("tardies");
  const termCols: number[] = [];
  labels.forEach((l, i) => {
    if (NOT_A_TERM.has(norm(l))) return;
    if (courseCol >= 0 && i < courseCol) return;
    if (absCol >= 0 && i > absCol) return;
    termCols.push(i);
  });

  const classes: PsClass[] = [];
  const termNames: string[] = termCols.map((i) => labels[i]!);
  const usedKeys = new Set<string>();
  for (let r = headerRow + 1; r < rows.length; r++) {
    const row = rows[r]!;
    if (!row.cells.length || row.cells.every((c) => c.header)) continue;
    if (/attendance totals/i.test(textOf(row.node))) continue;
    const cells = grid[r] ?? [];
    const scoreAnchors = links(row.node).filter((a) => isScoreLink(a.attrs.href!));

    // Course cell: by header, else the widest text cell that is not a grade link.
    let courseCell = courseCol >= 0 ? cells[courseCol] : undefined;
    if (!courseCell) courseCell = row.cells.filter((c) => !links(c.node).some((a) => isScoreLink(a.attrs.href!))).sort((a, b) => b.text.length - a.text.length)[0];
    if (!courseCell || !courseCell.text || courseCell.colspan > 3) continue;
    const course = parseCourseCell(courseCell);
    if (!course.name) continue;

    const terms: PsTermCell[] = [];
    const seenCells = new Set<TableCell>();
    const addTerm = (cell: TableCell, fallbackTerm: string) => {
      if (seenCells.has(cell) || cell === courseCell) return;
      seenCells.add(cell);
      const a = links(cell.node).find((x) => isScoreLink(x.attrs.href!));
      const q = a ? queryOf(a.attrs.href!) : null;
      const term = (q?.get("fg") || fallbackTerm).trim();
      if (!term) return;
      const g = parseGradeText(cell.text);
      if (!a && g.letter === null && g.percent === null) return; // empty cell: the class does not run in that term
      terms.push({ term, ...g, href: a?.attrs.href ?? null, begDate: parsePortalDate(q?.get("begdate")), endDate: parsePortalDate(q?.get("enddate")) });
    };
    if (termCols.length) {
      for (const i of termCols) if (cells[i]) addTerm(cells[i]!, labels[i] ?? "");
    } else {
      // No usable header: every cell holding a score link is a term cell, named by its `fg`.
      for (const c of row.cells) if (links(c.node).some((a) => isScoreLink(a.attrs.href!))) addTerm(c, "");
    }

    const period = expCol >= 0 ? cells[expCol]?.text || null : null;
    const frn = scoreAnchors.map((a) => queryOf(a.attrs.href!).get("frn")).find((v) => !!v);
    let key = frn ? `frn${frn}` : row.node.attrs.id ? row.node.attrs.id : `c-${slug(`${course.name}-${period ?? ""}`)}`;
    while (usedKeys.has(key)) key += "x";
    usedKeys.add(key);
    for (const t of terms) if (!termNames.includes(t.term)) termNames.push(t.term);

    classes.push({
      key,
      name: course.name,
      teacher: course.teacher,
      period,
      room: course.room,
      terms,
      absences: absCol >= 0 && cells[absCol] ? intOrNull(cells[absCol]!.text) : null,
      tardies: tarCol >= 0 && cells[tarCol] ? intOrNull(cells[tarCol]!.text) : null,
    });
  }
  return { recognised: true, reason: classes.length ? "" : "the grades table has no class rows", classes, termNames };
}

/**
 * The term to open score detail for: the one whose date window contains today
 * (the narrowest, so Q2 wins over S1 and Y1); between terms, the one that ended
 * most recently; without dates, the right-most term that has a grade.
 */
export function pickCurrentTerm(cls: PsClass, today: string): PsTermCell | null {
  const withLink = cls.terms.filter((t) => t.href);
  if (!withLink.length) return null;
  const spanDays = (t: PsTermCell) => (Date.parse(t.endDate!) - Date.parse(t.begDate!)) / 86_400_000;
  const dated = withLink.filter((t) => t.begDate && t.endDate);
  const running = dated.filter((t) => t.begDate! <= today && today <= t.endDate!);
  if (running.length) return running.sort((a, b) => spanDays(a) - spanDays(b))[0]!;
  const ended = dated.filter((t) => t.endDate! < today);
  if (ended.length) return ended.sort((a, b) => (a.endDate! === b.endDate! ? spanDays(a) - spanDays(b) : a.endDate! < b.endDate! ? 1 : -1))[0]!;
  const upcoming = dated.filter((t) => t.begDate! > today);
  if (upcoming.length) return upcoming.sort((a, b) => (a.begDate! === b.begDate! ? spanDays(a) - spanDays(b) : a.begDate! < b.begDate! ? -1 : 1))[0]!;
  const graded = withLink.filter((t) => t.letter !== null || t.percent !== null);
  return (graded.length ? graded : withLink).at(-1) ?? null;
}

// ---------------------------------------------------------------------------
// Class Score Detail (scores.html)
// ---------------------------------------------------------------------------

export interface PsScoreRow {
  /** ISO date or null. */
  dueDate: string | null;
  category: string | null;
  name: string;
  /** "18/20" when scored; null when not scored yet ("--/20"). */
  scoreText: string | null;
  earned: number | null;
  possible: number | null;
  percent: number | null;
  letter: string | null;
  missing: boolean;
  late: boolean;
  collected: boolean;
  exempt: boolean;
}

export interface PsScoresPage {
  /** The assignments table was found (it may still be empty). */
  recognised: boolean;
  reason: string;
  course: string | null;
  teacher: string | null;
  expression: string | null;
  finalLetter: string | null;
  finalPercent: number | null;
  assignments: PsScoreRow[];
}

const FLAGS = ["missing", "late", "collected", "exempt"] as const;
type Flag = (typeof FLAGS)[number];

/** Flags shown in a cell: icon class / alt / title / visible text naming a flag, hidden elements ignored. */
function flagsIn(cell: TableCell, columnLabel: string): Set<Flag> {
  const out = new Set<Flag>();
  const colFlag = FLAGS.find((f) => norm(columnLabel) === f);
  let visibleContent = false;
  const visit = (n: HtmlNode | string) => {
    if (typeof n === "string") {
      if (n.replace(/&nbsp;|\s/g, "")) visibleContent = true;
      return;
    }
    if (isHidden(n)) return;
    if (n.tag === "img" || n.tag === "i" || n.tag === "svg" || /\b(ps-)?icon\b|ps-icon-/i.test(n.attrs.class ?? "")) visibleContent = true;
    const hay = `${n.attrs.class ?? ""} ${n.attrs.alt ?? ""} ${n.attrs.title ?? ""} ${n.attrs["aria-label"] ?? ""}`.toLowerCase();
    for (const f of FLAGS) if (new RegExp(`(^|[^a-z])${f}([^a-z]|$)`).test(hay)) out.add(f);
    for (const c of n.children) visit(c);
  };
  for (const c of cell.node.children) visit(c);
  for (const f of FLAGS) if (new RegExp(`\\b${f}\\b`, "i").test(cell.text)) out.add(f);
  // A dedicated flag column: any visible mark in the cell sets that flag.
  if (colFlag && visibleContent) out.add(colFlag);
  return out;
}

function parseScoreText(text: string): { scoreText: string | null; earned: number | null; possible: number | null } {
  const m = /(-{1,2}|\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/.exec(text);
  if (!m) {
    const solo = /^\s*(\d+(?:\.\d+)?)\s*$/.exec(text);
    return solo ? { scoreText: solo[1]!, earned: Number(solo[1]), possible: null } : { scoreText: null, earned: null, possible: null };
  }
  const earned = /^-/.test(m[1]!) ? null : Number(m[1]);
  const possible = Number(m[2]);
  return { scoreText: earned === null ? null : `${m[1]}/${m[2]}`, earned, possible };
}

/** Parse a "Class Score Detail" page (one class, one term). */
export function parseScoresPage(html: string): PsScoresPage {
  const root = parseHtml(html);
  const out: PsScoresPage = { recognised: false, reason: "no assignments table (a Due Date / Assignment / Score header) was found", course: null, teacher: null, expression: null, finalLetter: null, finalPercent: null, assignments: [] };

  for (const table of byTag(root, "table")) {
    const rows = tableRows(table);
    if (!rows.length) continue;
    const grid = tableGrid(rows);
    const headerRow = rows.findIndex((r) => r.cells.length > 1 && r.cells.every((c) => c.header));
    if (headerRow < 0) continue;
    const labels = (grid[headerRow] ?? []).map((c) => headerLabel(c));
    const n = labels.map(norm);
    const find = (...names: string[]) => n.findIndex((l) => names.includes(l));

    // Summary table: Course | Teacher | Expression | Final Grade
    if (n.includes("course") && n.some((l) => l.startsWith("final grade")) && rows[headerRow + 1]) {
      const cells = grid[headerRow + 1] ?? [];
      out.course = cells[find("course")]?.text || null;
      out.teacher = cells[find("teacher")]?.text || null;
      out.expression = cells[find("expression", "exp")]?.text || null;
      const fg = parseGradeText(cells[n.findIndex((l) => l.startsWith("final grade"))]?.text ?? "");
      out.finalLetter = fg.letter;
      out.finalPercent = fg.percent;
      continue;
    }

    const nameCol = find("assignment", "assignment name", "name");
    const dueCol = find("due date", "due", "date due");
    const scoreCol = find("score", "points");
    if (nameCol < 0 || (dueCol < 0 && scoreCol < 0)) continue;
    const catCol = find("category");
    const pctCol = find("%", "percent", "pct");
    const letterCol = find("grade", "letter grade", "letter");
    const flagCols = n.map((l, i) => (/^(flags?|codes?)$/.test(l) || (FLAGS as readonly string[]).includes(l) || l === "absent" || l === "incomplete" ? i : -1)).filter((i) => i >= 0);

    out.recognised = true;
    out.reason = "";
    for (let r = headerRow + 1; r < rows.length; r++) {
      const row = rows[r]!;
      if (!row.cells.length || row.cells.every((c) => c.header) || isHidden(row.node)) continue;
      const cells = grid[r] ?? [];
      const nameCell = cells[nameCol];
      if (!nameCell || nameCell.colspan > 2 || !nameCell.text) continue; // "No assignments found." spans the table
      const flags = new Set<Flag>();
      const seen = new Set<TableCell>();
      for (const i of flagCols) {
        const c = cells[i];
        if (!c || seen.has(c)) continue;
        seen.add(c);
        for (const f of flagsIn(c, labels[i] ?? "")) flags.add(f);
      }
      const score = scoreCol >= 0 && cells[scoreCol] ? parseScoreText(cells[scoreCol]!.text) : { scoreText: null, earned: null, possible: null };
      // Modern markup puts the flag icons inside the score cell.
      if (scoreCol >= 0 && cells[scoreCol] && !flagCols.length) for (const f of flagsIn(cells[scoreCol]!, "")) flags.add(f);
      const pct = pctCol >= 0 && cells[pctCol] ? parseGradeText(cells[pctCol]!.text).percent : null;
      const letter = letterCol >= 0 && cells[letterCol] ? parseGradeText(cells[letterCol]!.text).letter : null;
      out.assignments.push({
        dueDate: dueCol >= 0 ? parsePortalDate(cells[dueCol]?.text) : null,
        category: catCol >= 0 ? cells[catCol]?.text || null : null,
        name: nameCell.text.replace(/\s*view description\s*$/i, "").trim(),
        ...score,
        percent: pct ?? (score.earned !== null && score.possible ? Math.round((score.earned / score.possible) * 1000) / 10 : null),
        letter,
        missing: flags.has("missing"),
        late: flags.has("late"),
        collected: flags.has("collected"),
        exempt: flags.has("exempt"),
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// normalisation into the module's shapes
// ---------------------------------------------------------------------------

export function powerschoolAssignmentId(courseKey: string, term: string, row: Pick<PsScoreRow, "dueDate" | "category" | "name">, ordinal: number): string {
  const h = createHash("sha1").update([courseKey, term, row.dueDate ?? "", row.category ?? "", row.name, String(ordinal)].join("\u0001")).digest("hex");
  return `ps_${h.slice(0, 20)}`;
}

export interface PsDetail {
  classKey: string;
  term: string;
  page: PsScoresPage;
}

/**
 * Home table + the score-detail pages that were read → courses, term grades and
 * score rows. `dayStart` turns an ISO date into epoch ms in the owner's
 * timezone (injected so this stays pure).
 */
export function normalizePowerSchool(
  home: PsHome,
  details: PsDetail[],
  today: string,
  dayStart: (isoDate: string) => number,
): { courses: SchoolCourse[]; assignments: NormalizedAssignment[]; grades: NormalizedGrade[]; complete: { courseId: string; term: string }[] } {
  const courses: SchoolCourse[] = [];
  const grades: NormalizedGrade[] = [];
  const assignments: NormalizedAssignment[] = [];
  const complete: { courseId: string; term: string }[] = [];
  const byKey = new Map(home.classes.map((c) => [c.key, c]));

  for (const c of home.classes) {
    courses.push({ id: c.key, name: c.name, teacher: c.teacher, period: c.period, room: c.room, currentTerm: pickCurrentTerm(c, today)?.term ?? null, absences: c.absences, tardies: c.tardies });
    for (const t of c.terms) grades.push({ courseId: c.key, courseName: c.name, term: t.term, letter: t.letter, percent: t.percent });
  }
  for (const d of details) {
    const cls = byKey.get(d.classKey);
    if (!cls || !d.page.recognised) continue;
    complete.push({ courseId: cls.key, term: d.term });
    const counts = new Map<string, number>();
    for (const row of d.page.assignments) {
      const sig = `${row.dueDate}|${row.category}|${row.name}`;
      const ordinal = counts.get(sig) ?? 0;
      counts.set(sig, ordinal + 1);
      assignments.push({
        id: powerschoolAssignmentId(cls.key, d.term, row, ordinal),
        courseId: cls.key,
        courseName: cls.name,
        title: row.name,
        description: null,
        dueAt: row.dueDate ? dayStart(row.dueDate) : null,
        dueDateOnly: true,
        link: null,
        maxPoints: row.possible,
        workType: null,
        submissionState: null,
        late: row.late,
        missing: row.missing,
        collected: row.collected,
        exempt: row.exempt,
        assignedGrade: row.earned,
        draftGrade: null,
        category: row.category,
        scoreText: row.scoreText,
        percent: row.percent,
        letter: row.letter,
        term: d.term,
        updatedAt: null,
      });
    }
  }
  return { courses, assignments, grades, complete };
}
