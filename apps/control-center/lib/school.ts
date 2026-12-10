// Pure helpers for the School page and the shell's school-mode chip
// (docs/SCHOOL.md). No React and no fetch here, so `bun test lib` covers them.
import type { SchoolAssignment, SchoolCounts, SchoolSourceState, SchoolSourceStatus } from "@jarvis/shared";

const count = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

// ---- school-mode chip -----------------------------------------------------------

export type ChipCounts = Pick<SchoolCounts, "dueSoon" | "overdue">;

/** Something needs the owner: overdue work, or work due within 24 h. */
export function chipUrgent(c: ChipCounts): boolean {
  return count(c.overdue) > 0 || count(c.dueSoon) > 0;
}

/** "School · 2 due · 16 overdue"; a zero part is left out; "School" when nothing is pressing. */
export function chipText(c: ChipCounts): string {
  const parts = ["School"];
  if (count(c.dueSoon) > 0) parts.push(`${count(c.dueSoon)} due`);
  if (count(c.overdue) > 0) parts.push(`${count(c.overdue)} overdue`);
  return parts.join(" · ");
}

/** Spoken form: "School: 2 due within 24 hours, 16 overdue". */
export function chipAriaLabel(c: ChipCounts): string {
  const parts: string[] = [];
  if (count(c.dueSoon) > 0) parts.push(`${count(c.dueSoon)} due within 24 hours`);
  if (count(c.overdue) > 0) parts.push(`${count(c.overdue)} overdue`);
  return parts.length ? `School: ${parts.join(", ")}` : "School: nothing due within 24 hours";
}

/** Page subtitle: "5 to do · 2 due today · 16 overdue · 6 courses". */
export function countsSummary(c: SchoolCounts): string {
  const parts = [`${count(c.todo)} to do`];
  if (count(c.dueToday) > 0) parts.push(`${count(c.dueToday)} due today`);
  if (count(c.overdue) > 0) parts.push(`${count(c.overdue)} overdue`);
  if (count(c.courses) > 0) parts.push(`${count(c.courses)} course${count(c.courses) === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

// ---- time ---------------------------------------------------------------------------

/** The zone if `Intl` accepts it, else undefined (= the browser's own zone). */
export function safeTimeZone(tz: string | null | undefined): string | undefined {
  if (!tz) return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return undefined;
  }
}

/** Calendar day "YYYY-MM-DD" of an instant in a zone. */
export function dayKeyIn(ms: number, tz?: string | null): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: safeTimeZone(tz), year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Whole calendar days from `now` to `ms` in a zone (0 = same day, 1 = tomorrow, -1 = yesterday). */
export function dayDiff(ms: number, now: number, tz?: string | null): number {
  const a = Date.parse(`${dayKeyIn(ms, tz)}T00:00:00Z`);
  const b = Date.parse(`${dayKeyIn(now, tz)}T00:00:00Z`);
  return Math.round((a - b) / 86_400_000);
}

// Newer ICU puts a narrow no-break space before AM/PM; keep plain spaces in the UI.
const plain = (s: string) => s.replace(/[  ]/g, " ");

/**
 * Due time in the owner's zone: "Today, 11:59 PM", "Tomorrow, 8:00 AM",
 * "Fri, 3:00 PM" (within a week), "Dec 18, 11:59 PM", "Jan 5, 2027, 9:00 AM"
 * (another year). Date-only sources drop the time. null → "No due date".
 */
export function formatDue(
  a: Pick<SchoolAssignment, "dueAt" | "dueDateOnly">,
  tz: string | null | undefined,
  now: number,
  locale?: string,
): string {
  if (a.dueAt == null || !Number.isFinite(a.dueAt)) return "No due date";
  const timeZone = safeTimeZone(tz);
  const d = new Date(a.dueAt);
  const diff = dayDiff(a.dueAt, now, timeZone);
  let day: string;
  if (diff === 0) day = "Today";
  else if (diff === 1) day = "Tomorrow";
  else if (diff === -1) day = "Yesterday";
  else if (diff > 1 && diff < 7) day = new Intl.DateTimeFormat(locale, { timeZone, weekday: "short" }).format(d);
  else {
    const sameYear = dayKeyIn(a.dueAt, timeZone).slice(0, 4) === dayKeyIn(now, timeZone).slice(0, 4);
    day = new Intl.DateTimeFormat(locale, { timeZone, month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) }).format(d);
  }
  if (a.dueDateOnly) return plain(day);
  const time = new Intl.DateTimeFormat(locale, { timeZone, hour: "numeric", minute: "2-digit" }).format(d);
  return plain(`${day}, ${time}`);
}

/** How far past due: "20 min late", "5 h late", "3 days late", "6 weeks late"; "" when not late. */
export function lateBy(dueAt: number | null | undefined, now: number): string {
  if (dueAt == null || !Number.isFinite(dueAt)) return "";
  const ms = now - dueAt;
  if (ms <= 0) return "";
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${Math.max(1, min)} min late`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h late`;
  const d = Math.floor(h / 24);
  if (d < 14) return `${d} day${d === 1 ? "" : "s"} late`;
  return `${Math.floor(d / 7)} weeks late`;
}

/** "just now", "5 min ago", "3 h ago", "2 d ago"; "never" without a time. */
export function relativePast(ms: number | null | undefined, now: number): string {
  if (!ms || !Number.isFinite(ms)) return "never";
  const s = Math.max(0, Math.floor((now - ms) / 1000));
  if (s < 60) return "just now";
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

/** "in 25 min", "in 2 h", "in 3 d"; "any moment" when the time has come. */
export function relativeFuture(ms: number | null | undefined, now: number): string {
  if (!ms || !Number.isFinite(ms)) return "";
  const s = Math.ceil((ms - now) / 1000);
  if (s <= 60) return "any moment";
  const min = Math.round(s / 60);
  if (min < 60) return `in ${min} min`;
  const h = Math.round(min / 60);
  if (h < 24) return `in ${h} h`;
  return `in ${Math.round(h / 24)} d`;
}

/** One status line per source: "Synced 5 min ago · next in 25 min". */
export function syncLine(s: Pick<SchoolSourceStatus, "syncing" | "lastSuccessAt" | "lastAttemptAt" | "nextSyncAt">, now: number): string {
  if (s.syncing) return "Syncing…";
  const next = s.nextSyncAt && s.nextSyncAt > 0 ? relativeFuture(s.nextSyncAt, now) : "";
  const tail = next ? ` · next ${next}` : "";
  if (s.lastSuccessAt) return `Synced ${relativePast(s.lastSuccessAt, now)}${tail}`;
  if (s.lastAttemptAt) return `Not synced yet · last try ${relativePast(s.lastAttemptAt, now)}${tail}`;
  return `Never synced${tail}`;
}

// ---- reminder settings ----------------------------------------------------------------

export const LEAD_HOURS_MAX = 336;
export const LEAD_HOURS_LIMIT = 6;

export type LeadHoursParse = { ok: true; value: number[] } | { ok: false; error: string };

/** "24, 2" → [24, 2] (largest first, duplicates dropped). Empty text = no due-soon nudges. */
export function parseLeadHours(text: string): LeadHoursParse {
  const parts = text
    .split(/[,;\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d+(\.\d+)?h?$/i.test(p)) return { ok: false, error: `"${p}" is not a number of hours` };
    const n = Number(p.replace(/h$/i, ""));
    if (!(n > 0)) return { ok: false, error: "Each lead time must be more than 0 hours" };
    if (n > LEAD_HOURS_MAX) return { ok: false, error: `Lead times go up to ${LEAD_HOURS_MAX} hours (two weeks)` };
    if (!out.includes(n)) out.push(n);
  }
  if (out.length > LEAD_HOURS_LIMIT) return { ok: false, error: `At most ${LEAD_HOURS_LIMIT} lead times` };
  return { ok: true, value: out.sort((a, b) => b - a) };
}

export function formatLeadHours(hours: readonly number[] | null | undefined): string {
  return (hours ?? []).join(", ");
}

export function isHHMM(s: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
}

// ---- display ----------------------------------------------------------------------------

export type SchoolTone = "default" | "muted" | "strong" | "signal" | "fail" | "ok";

export function sourceStateInfo(state: SchoolSourceState | string): { label: string; tone: SchoolTone } {
  switch (state) {
    case "ready":
      return { label: "Connected", tone: "ok" };
    case "needs_setup":
      return { label: "Not connected", tone: "strong" };
    case "needs_signin":
      return { label: "Sign-in needed", tone: "signal" };
    case "error":
      return { label: "Sync failed", tone: "fail" };
    case "unavailable":
      return { label: "Unavailable", tone: "muted" };
    default:
      return { label: String(state).replace(/_/g, " "), tone: "default" };
  }
}

/** 93 → "93%", 89.46 → "89.5%", null → "". */
export function formatPercent(p: number | null | undefined): string {
  if (p == null || !Number.isFinite(p)) return "";
  return `${Math.round(p * 10) / 10}%`;
}

/** Term grade as text: "B+ 88%", "A", "91.5%"; "—" when the portal shows nothing yet. */
export function gradeText(letter: string | null | undefined, percent: number | null | undefined): string {
  const parts = [letter?.trim() || "", formatPercent(percent)].filter(Boolean);
  return parts.length ? parts.join(" ") : "—";
}

const trimNum = (n: number) => String(Math.round(n * 100) / 100);

/** Score for a graded row: "18/20 · 90% · A-". Uses PowerSchool's own text when present, else Classroom points. */
export function scoreLine(a: Pick<SchoolAssignment, "scoreText" | "percent" | "letter" | "assignedGrade" | "draftGrade" | "maxPoints">): string {
  const parts: string[] = [];
  const grade = a.assignedGrade ?? null;
  const max = a.maxPoints ?? null;
  if (a.scoreText && a.scoreText.trim()) parts.push(a.scoreText.trim());
  else if (grade != null && max != null && max > 0) parts.push(`${trimNum(grade)}/${trimNum(max)}`);
  else if (grade != null) parts.push(trimNum(grade));
  const pct = a.percent ?? (grade != null && max != null && max > 0 ? (grade / max) * 100 : null);
  if (pct != null && Number.isFinite(pct)) parts.push(formatPercent(pct));
  if (a.letter && a.letter.trim()) parts.push(a.letter.trim());
  return parts.join(" · ");
}

export interface AssignmentHint {
  text: string;
  tone: SchoolTone;
}

/** Small flags beside a row: Missing / Late / Exempt / Collected, and Classroom's started / unsubmitted / draft-grade states. */
export function assignmentHints(a: Pick<SchoolAssignment, "late" | "missing" | "collected" | "exempt" | "submissionState" | "draftGrade" | "assignedGrade" | "maxPoints" | "status">): AssignmentHint[] {
  const out: AssignmentHint[] = [];
  if (a.missing) out.push({ text: "Missing", tone: "fail" });
  if (a.late) out.push({ text: "Late", tone: "fail" });
  if (a.exempt) out.push({ text: "Exempt", tone: "muted" });
  if (a.collected) out.push({ text: "Collected", tone: "ok" });
  if (a.status !== "done") {
    if (a.submissionState === "RECLAIMED_BY_STUDENT") out.push({ text: "Unsubmitted", tone: "signal" });
    else if (a.submissionState === "CREATED") out.push({ text: "Started", tone: "default" });
    if (a.draftGrade != null && a.assignedGrade == null) {
      out.push({ text: a.maxPoints ? `Draft grade ${trimNum(a.draftGrade)}/${trimNum(a.maxPoints)}` : `Draft grade ${trimNum(a.draftGrade)}`, tone: "default" });
    }
  }
  return out;
}

/** Only http(s) links are rendered as links (the value comes from a remote API). */
export function safeHref(link: string | null | undefined): string | null {
  return link && /^https?:\/\//i.test(link) ? link : null;
}
