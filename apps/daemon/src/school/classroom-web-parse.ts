// Pure reader for Google Classroom's student To-do pages, as RENDERED in the
// browser (classroom-web.ts hands over document.documentElement.outerHTML).
// Classroom is a JavaScript app with obfuscated, frequently changing class
// names, so nothing here looks at classes. The stable signals are:
//   • item links:   href …/c/<courseId>/a/<itemId>[/details]   (one per assignment)
//   • course links: href …/c/<courseId>                          (navigation drawer)
//   • visible text: the title, the course name and the due text ("Due tomorrow")
//   • which list the page is (Assigned, Missing or Done)
// No I/O: `now` and the timezone are passed in. Tune against real pages saved
// by debug capture (docs/SCHOOL.md → Google Classroom in browser mode).
import { localParts } from "../pulse/quiet";
import { decodeEntities, type HtmlNode, isHidden, parseHtml, textOf, walk } from "./html";
import { localWeekday, zonedEpoch } from "./time";
import type { NormalizedAssignment, SchoolCourse } from "./types";

export const CLASSROOM_ORIGIN = "https://classroom.google.com";
const CLASSROOM_HOST = "classroom.google.com";

/** The three student To-do lists. */
export type TodoList = "assigned" | "missing" | "done";

// ---------------------------------------------------------------------------
// links and ids
// ---------------------------------------------------------------------------

const ID = "[A-Za-z0-9_-]{4,}";
/** …/c/<courseId>/a/<itemId>… (optionally under /u/<n>/, relative or absolute). */
const ITEM_HREF = new RegExp(`^(?:https://classroom\\.google\\.com)?(?:\\./)?/?(?:u/\\d+/)?c/(${ID})/a/(${ID})(?:[/?#]|$)`);
/** …/c/<courseId> exactly: a course's stream link (navigation drawer, course chips). */
const COURSE_HREF = new RegExp(`^(?:https://classroom\\.google\\.com)?(?:\\./)?/?(?:u/\\d+/)?c/(${ID})/?(?:[?#]|$)`);
/** Links to the To-do lists themselves (the tab strip): a sign the Classroom app rendered. */
const TODO_TAB_HREF = /\/a\/(?:not-turned-in|missing|turned-in)(?:[/?#]|$)/;

/**
 * Classroom puts ids in URLs as base64 of the decimal API id ("NTI4MDY3NzY0MTU3"
 * → "528067764157"). Decoding them gives the same ids the Classroom API uses,
 * so the browser and API modes fill the "classroom" source with the same rows.
 * Null when the segment is not such an encoding.
 */
export function decodeClassroomId(segment: string): string | null {
  const b64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]+$/.test(b64)) return null;
  const decoded = Buffer.from(b64, "base64").toString("latin1");
  if (!/^\d{5,25}$/.test(decoded)) return null;
  // Round-trip: only a faithful encoding counts (lenient base64 decoding must not invent ids).
  return Buffer.from(decoded, "latin1").toString("base64").replace(/=+$/, "") === b64.replace(/=+$/, "") ? decoded : null;
}

export function matchItemHref(href: string): { course: string; item: string } | null {
  const m = ITEM_HREF.exec(href.trim());
  return m ? { course: m[1]!, item: m[2]! } : null;
}

export function matchCourseHref(href: string): string | null {
  const m = COURSE_HREF.exec(href.trim());
  return m ? m[1]! : null;
}

/** The assignment's id: the API's coursework id when the URL encodes one, else courseId:itemId. */
export function assignmentId(course: string, item: string): string {
  const c = decodeClassroomId(course);
  const i = decodeClassroomId(item);
  return c && i ? i : `${course}:${item}`;
}

export const courseIdOf = (course: string): string => decodeClassroomId(course) ?? course;

/** Same shape as the API's alternateLink (no /u/<n>/, so it opens with whichever account the owner's browser picks). */
export const itemLink = (course: string, item: string): string => `${CLASSROOM_ORIGIN}/c/${course}/a/${item}/details`;

// ---------------------------------------------------------------------------
// due text
// ---------------------------------------------------------------------------

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTH_RE = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
const WEEKDAY_RE = "(sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?)\\.?";
const TIME_RE = "(\\d{1,2})(?::(\\d{2}))?\\s*([ap])\\.?\\s*m\\.?|(\\d{1,2}):(\\d{2})";
const DAY_SUFFIX = "(?:st|nd|rd|th)?";

const PREFIX = "^(?:due\\s*:?\\s*)?(?:on\\s+|by\\s+)?";
const TIME_TAIL = `(?:\\s*,?\\s*(?:at\\s+|by\\s+)?(?:${TIME_RE}))?$`;
const RE_RELATIVE = new RegExp(`${PREFIX}(today|tonight|tomorrow|yesterday)${TIME_TAIL}`);
const RE_WEEKDAY = new RegExp(`${PREFIX}${WEEKDAY_RE}${TIME_TAIL}`);
const RE_MONTH_DAY = new RegExp(`${PREFIX}(?:${WEEKDAY_RE},?\\s+)?${MONTH_RE}\\s+(\\d{1,2})${DAY_SUFFIX}(?:,?\\s*(\\d{4}))?${TIME_TAIL}`);
const RE_DAY_MONTH = new RegExp(`${PREFIX}(?:${WEEKDAY_RE},?\\s+)?(\\d{1,2})${DAY_SUFFIX}\\s+${MONTH_RE}(?:,?\\s*(\\d{4}))?${TIME_TAIL}`);
const RE_NUMERIC = new RegExp(`${PREFIX}(\\d{1,2})/(\\d{1,2})(?:/(\\d{2}|\\d{4}))?${TIME_TAIL}`);
const RE_TIME_ONLY = new RegExp(`^due\\s*:?\\s*(?:at\\s+|by\\s+)?(?:${TIME_RE})$`);
const RE_NO_DUE = /^(?:no due date|no deadline|due date not set)$/;

/**
 * Which way an undated weekday or a yearless date points: the Assigned list is
 * upcoming work, the Missing list is past work, Done can be either.
 */
export type DueDirection = "future" | "past" | "nearest";

export interface DueParse {
  /** Epoch ms; null = the item says it has no due date. */
  dueAt: number | null;
  /** No time was shown: dueAt is 23:59 local on that day. */
  dateOnly: boolean;
}

const DIRECTION: Record<TodoList, DueDirection> = { assigned: "future", missing: "past", done: "nearest" };

/** The time groups starting at `at`: 12-hour (h, min, a|p) then 24-hour (h, min). undefined = no time shown, null = impossible. */
function hourOf(m: RegExpExecArray, at: number): { h: number; min: number } | null | undefined {
  if (m[at] !== undefined) {
    const h = Number(m[at]);
    const min = m[at + 1] !== undefined ? Number(m[at + 1]) : 0;
    if (h < 1 || h > 12 || min > 59) return null;
    return { h: (h % 12) + (m[at + 2] === "p" ? 12 : 0), min };
  }
  if (m[at + 3] !== undefined) {
    const h = Number(m[at + 3]);
    const min = Number(m[at + 4]);
    if (h > 23 || min > 59) return null;
    return { h, min };
  }
  return undefined;
}

const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const ymdPlus = (y: number, m: number, d: number, n: number): [number, number, number] => {
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()];
};
const dayNumber = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) / 86_400_000;

/** Pick the year for a yearless month/day relative to today. */
function resolveYear(month: number, day: number, today: [number, number, number], dir: DueDirection): number | null {
  const [ty, tm, td] = today;
  const now = dayNumber(ty, tm, td);
  const candidates = [ty - 1, ty, ty + 1].filter((y) => day <= daysIn(y, month));
  if (!candidates.length) return null;
  const diff = (y: number) => dayNumber(y, month, day) - now;
  if (dir === "future") return candidates.find((y) => diff(y) >= -7) ?? candidates.at(-1)!;
  if (dir === "past") return [...candidates].reverse().find((y) => diff(y) <= 1) ?? candidates[0]!;
  return candidates.reduce((best, y) => (Math.abs(diff(y)) < Math.abs(diff(best)) ? y : best));
}

/**
 * Read a due text as Classroom shows it: "Due today", "Due tomorrow, 11:59 PM",
 * "Due Friday", "Due Dec 12", "Due Dec 12, 2026 11:59 PM", "12 Dec", "12/12",
 * "No due date". Returns null when the text is not a due text at all (so a
 * title or a course name is never mistaken for one: the whole text must match).
 */
export function parseDueText(raw: string, now: number, tz: string, dir: DueDirection = "nearest"): DueParse | null {
  const s = decodeEntities(raw).replace(/[\s  ]+/g, " ").trim().toLowerCase();
  if (!s || s.length > 60) return null;
  if (RE_NO_DUE.test(s)) return { dueAt: null, dateOnly: false };
  const p = localParts(now, tz);
  const today: [number, number, number] = [p.year, p.month, p.day];
  let ymd: [number, number, number] | null = null;
  let time: { h: number; min: number } | null | undefined;
  let m: RegExpExecArray | null;

  if ((m = RE_RELATIVE.exec(s))) {
    const offset = m[1] === "tomorrow" ? 1 : m[1] === "yesterday" ? -1 : 0;
    ymd = ymdPlus(...today, offset);
    time = hourOf(m, 2);
  } else if ((m = RE_WEEKDAY.exec(s))) {
    const wd = WEEKDAYS.indexOf(m[1]!.slice(0, 3));
    const todayWd = localWeekday(now, tz);
    const ahead = (wd - todayWd + 7) % 7;
    ymd = ymdPlus(...today, dir === "past" ? -((todayWd - wd + 7) % 7) : ahead);
    time = hourOf(m, 2);
  } else if ((m = RE_MONTH_DAY.exec(s))) {
    const month = MONTHS.indexOf(m[2]!.slice(0, 3)) + 1;
    const day = Number(m[3]);
    const year = m[4] ? Number(m[4]) : resolveYear(month, day, today, dir);
    if (year === null || day < 1 || day > daysIn(year, month)) return null;
    ymd = [year, month, day];
    time = hourOf(m, 5);
  } else if ((m = RE_DAY_MONTH.exec(s))) {
    const day = Number(m[2]);
    const month = MONTHS.indexOf(m[3]!.slice(0, 3)) + 1;
    const year = m[4] ? Number(m[4]) : resolveYear(month, day, today, dir);
    if (year === null || day < 1 || day > daysIn(year, month)) return null;
    ymd = [year, month, day];
    time = hourOf(m, 5);
  } else if ((m = RE_NUMERIC.exec(s))) {
    const month = Number(m[1]);
    const day = Number(m[2]);
    if (month < 1 || month > 12) return null;
    const year = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : resolveYear(month, day, today, dir);
    if (year === null || day < 1 || day > daysIn(year, month)) return null;
    ymd = [year, month, day];
    time = hourOf(m, 4);
  } else if ((m = RE_TIME_ONLY.exec(s))) {
    ymd = today;
    time = hourOf(m, 1);
    if (!time) return null;
  } else {
    return null;
  }
  if (time === null) return null; // a time was there but impossible ("13:75")
  const [y, mo, d] = ymd;
  return time ? { dueAt: zonedEpoch(y, mo, d, time.h, time.min, tz), dateOnly: false } : { dueAt: zonedEpoch(y, mo, d, 23, 59, tz), dateOnly: true };
}

// ---------------------------------------------------------------------------
// page classification
// ---------------------------------------------------------------------------

export type ClassroomPageKind = "todo" | "signin" | "challenge" | "other";

/** Google's "verify it's you" / CAPTCHA / unusual-traffic pages. JARVIS never answers them. */
const CHALLENGE_PATH = /\/(?:signin\/(?:v2\/)?challenge|v3\/signin\/challenge|challenge|speedbump|sorry|signin\/rejected|interstitial)(?:[/?#]|$)|captcha/i;
const CHALLENGE_TEXT = /verify it[’']s you|unusual traffic|confirm it[’']s you|\bcaptcha\b|not a robot/i;

/**
 * Where did the browser end up? Decided from the URL first: any page off
 * classroom.google.com is a sign-in page (accounts.google.com, the school's
 * SSO) or a challenge, and its DOM is never read. On Classroom itself a
 * signed-out landing page or a challenge interstitial is told apart by text.
 */
export function classifyClassroomPage(url: string, html = ""): { kind: ClassroomPageKind; reason: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { kind: "other", reason: `not a web address ("${url.slice(0, 60)}")` };
  }
  if (u.protocol !== "https:" || u.hostname !== CLASSROOM_HOST) {
    if (CHALLENGE_PATH.test(u.pathname)) return { kind: "challenge", reason: `Google asked to verify it's you at ${u.hostname}${u.pathname.slice(0, 60)}` };
    return { kind: "signin", reason: `the browser was sent to ${u.hostname} to sign in` };
  }
  const hasItems = ITEM_HREF_ANY.test(html);
  if (!hasItems && CHALLENGE_TEXT.test(stripScripts(html))) return { kind: "challenge", reason: "Classroom showed a \"verify it's you\" check" };
  const signedOutLinks = /href\s*=\s*["']?https:\/\/accounts\.google\.com\/(?:ServiceLogin|signin|AccountChooser)/i.test(html);
  if (!hasItems && signedOutLinks && !COURSE_HREF_ANY.test(html) && !TODO_TAB_HREF.test(html)) return { kind: "signin", reason: "Classroom showed its signed-out page" };
  if (/^\/(?:u\/\d+\/)?a\//.test(u.pathname)) return { kind: "todo", reason: "" };
  return { kind: "other", reason: `Classroom page ${u.pathname.slice(0, 60)}` };
}

const ITEM_HREF_ANY = /href\s*=\s*["']?(?:https:\/\/classroom\.google\.com)?(?:\.\/)?\/?(?:u\/\d+\/)?c\/[A-Za-z0-9_-]{4,}\/a\/[A-Za-z0-9_-]{4,}/;
const COURSE_HREF_ANY = /href\s*=\s*["']?(?:https:\/\/classroom\.google\.com)?(?:\.\/)?\/?(?:u\/\d+\/)?c\/[A-Za-z0-9_-]{4,}\/?["'?#\s>]/;
const stripScripts = (html: string) => html.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ");

// ---------------------------------------------------------------------------
// To-do page
// ---------------------------------------------------------------------------

export interface ClassroomWebItem {
  id: string;
  courseId: string;
  courseName: string;
  title: string;
  link: string;
  list: TodoList;
  dueText: string | null;
  dueAt: number | null;
  dueDateOnly: boolean;
  /** Shown as missing (the Missing list, or a "Missing" label). */
  missing: boolean;
  late: boolean;
  /** Same vocabulary as the API: NEW (to do) | TURNED_IN | RETURNED (graded). */
  submissionState: "NEW" | "TURNED_IN" | "RETURNED";
  assignedGrade: number | null;
  maxPoints: number | null;
}

export interface TodoPage {
  list: TodoList;
  /** The page is a Classroom To-do page this parser understands (items, an explicit empty list, or the app's own To-do navigation). */
  recognised: boolean;
  /** Why not, when not. */
  reason: string;
  items: ClassroomWebItem[];
  /** Courses from the navigation drawer (id → name), even those with nothing to do. */
  courses: SchoolCourse[];
  /** The page said in words that the list is empty ("No work missing"). */
  emptyState: boolean;
  /** The signed-in Google account, when the page shows it. */
  account: string | null;
}

/** Wording of an empty list. Tune here when Classroom words it differently. */
export const EMPTY_STATE_TEXT = [/\bno (?:work|assignments?|items?)\b/i, /\bnothing (?:to do|due|missing|here|to see)\b/i, /\ball caught up\b/i, /\bwoo-?hoo\b/i];
/** Status words Classroom shows next to an item; a label is one of these alone or followed by a date or points ("Turned in Dec 3", "Graded 95/100"). */
const STATUS_WORDS = /^(?:turned in|handed in|submitted|done|marked as done|graded|returned|missing|assigned|draft|not turned in|unsubmitted|excused|reclaimed|late)(?: late)?(?:[\s:,·-]+(.*))?$/i;
const POINTS = /^(\d+(?:\.\d+)?)\s*(?:\/|out of)\s*(\d+(?:\.\d+)?)(?:\s*points?)?$/i;
const POINTS_IN = /(\d+(?:\.\d+)?)\s*(?:\/|out of)\s*(\d+(?:\.\d+)?)/i;
const POINTS_ONLY = /^\d+(?:\.\d+)?\s*points?$/i;

/** "Missing", "Turned in late", "Turned in on Dec 3", "Graded 95/100", "18/20" — but not a title such as "Draft essay". */
function isStatusLabel(s: string, now: number, tz: string): boolean {
  if (POINTS.test(s) || POINTS_ONLY.test(s) || /^due$/i.test(s)) return true;
  const m = STATUS_WORDS.exec(s);
  if (!m) return false;
  const tail = (m[1] ?? "").trim().replace(/^(?:on|at)\s+/i, "");
  return !tail || POINTS.test(tail) || POINTS_ONLY.test(tail) || parseDueText(tail, now, tz) !== null;
}
const SKIP_TAGS = new Set(["script", "style", "noscript", "template", "svg", "head"]);
/** Formatting tags that do not split a label in two. */
const INLINE = new Set(["b", "i", "em", "strong", "u", "small", "sup", "sub", "mark", "abbr", "time", "bdi", "bdo", "wbr"]);

const hiddenNode = (n: HtmlNode) => isHidden(n) || n.attrs["aria-hidden"] === "true";
const clean = (s: string) => decodeEntities(s).replace(/[\s  ]+/g, " ").trim();

/** Visible text of a subtree, one string per element that holds text directly ("labels"). */
export function textSegments(node: HtmlNode): string[] {
  const out: string[] = [];
  let buf = "";
  const flush = () => {
    const t = clean(buf);
    if (t && out[out.length - 1] !== t) out.push(t);
    buf = "";
  };
  const visit = (n: HtmlNode | string) => {
    if (typeof n === "string") {
      buf += n;
      return;
    }
    if (SKIP_TAGS.has(n.tag) || hiddenNode(n)) return;
    if (n.tag === "br") {
      flush();
      return;
    }
    const inline = INLINE.has(n.tag);
    if (!inline) flush();
    for (const c of n.children) visit(c);
    if (!inline) flush();
  };
  visit(node);
  flush();
  return out;
}

const isHeading = (n: HtmlNode) => /^h[1-6]$/.test(n.tag) || n.attrs.role === "heading" || n.attrs["aria-expanded"] !== undefined;

/** The signed-in account from the account button ("Google Account: Sam Lee (sam@school.org)"). */
function accountOf(html: string): string | null {
  const m = /aria-label\s*=\s*["']Google Account:[^"']*?\(([^)"'\s]+@[^)"'\s]+)\)/i.exec(html);
  return m ? clean(m[1]!) : null;
}

/** First label of a course link that reads like a name (the drawer puts the course initial first). */
function courseLinkName(a: HtmlNode): string | null {
  const segs = textSegments(a).filter((s) => s.length > 2);
  return segs[0] ?? (a.attrs["aria-label"] ? clean(a.attrs["aria-label"]) : null);
}

interface Found {
  course: string;
  item: string;
  anchor: HtmlNode;
  section: string | null;
}

/**
 * For every element: the one item key found under it, "many" when it holds
 * links to several items, or null. Lets an item's card be found by climbing
 * from its link until the next level up would also hold another item.
 */
function itemKeysUnder(root: HtmlNode): Map<HtmlNode, string | null> {
  const memo = new Map<HtmlNode, string | null>();
  const visit = (n: HtmlNode): string | null => {
    let key: string | null = null;
    if (n.tag === "a") {
      const m = matchItemHref(n.attrs.href ?? "");
      if (m) key = `${m.course}/${m.item}`;
    }
    for (const c of n.children) {
      if (typeof c === "string") continue;
      const k = visit(c);
      if (k === null) continue;
      if (key === null) key = k;
      else if (key !== k) key = "many";
    }
    memo.set(n, key);
    return key;
  };
  visit(root);
  return memo;
}

function itemCard(anchor: HtmlNode, key: string, keys: Map<HtmlNode, string | null>): HtmlNode {
  let card = anchor;
  for (let depth = 0; depth < 8; depth++) {
    if (card.tag === "li" || card.attrs.role === "listitem" || card.attrs.role === "option") break;
    const up = card.parent;
    if (!up || up.tag === "#root" || up.tag === "body" || up.tag === "html" || keys.get(up) !== key) break;
    card = up;
  }
  return card;
}

/** Read one To-do list page. `list` says which tab it is; due texts are read relative to `now` in `tz`. */
export function parseTodoPage(html: string, list: TodoList, now: number, tz: string): TodoPage {
  const root = parseHtml(html);
  const courseNames = new Map<string, string>();
  const found = new Map<string, Found>();
  let section: string | null = null;
  let tabs = false;
  walk(root, (n) => {
    if (SKIP_TAGS.has(n.tag)) return false;
    if (isHeading(n) && !matchItemHref(n.attrs.href ?? "")) {
      const t = textOf(n);
      if (t && t.length <= 60) section = t;
    }
    if (n.tag !== "a") return;
    const href = n.attrs.href ?? "";
    const item = matchItemHref(href);
    if (item) {
      const key = `${item.course}/${item.item}`;
      if (!found.has(key)) found.set(key, { ...item, anchor: n, section });
      return;
    }
    const course = matchCourseHref(href);
    if (course) {
      const name = courseLinkName(n);
      if (name && !courseNames.has(courseIdOf(course))) courseNames.set(courseIdOf(course), name);
    }
    if (TODO_TAB_HREF.test(href)) tabs = true;
  });

  const keys = itemKeysUnder(root);
  const dir = DIRECTION[list];
  type Draft = { f: Found; rest: string[]; due: DueParse | null; dueText: string | null; labels: string[] };
  const drafts: Draft[] = [];
  for (const [key, f] of found) {
    const segs = textSegments(itemCard(f.anchor, key, keys));
    const labels: string[] = [];
    const rest: string[] = [];
    let due: DueParse | null = null;
    let dueText: string | null = null;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i]!;
      if (!due) {
        // "Due" + "Dec 12" + "11:59 PM" may sit in separate elements: try the longest run first.
        let hit: { p: DueParse; text: string; len: number } | null = null;
        for (let len = Math.min(3, segs.length - i); len >= 1 && !hit; len--) {
          const text = segs.slice(i, i + len).join(" ");
          const p = parseDueText(text, now, tz, dir);
          if (p) hit = { p, text, len };
        }
        if (hit) {
          due = hit.p;
          dueText = hit.text;
          i += hit.len - 1;
          continue;
        }
      }
      if (isStatusLabel(s, now, tz)) {
        // "Turned in" + "Dec 3": that date is when it was handed in, not the due date.
        const next = segs[i + 1];
        if (next && !/^due\b/i.test(next) && !/^(?:due|missing|assigned)$/i.test(s) && parseDueText(next, now, tz) !== null) {
          labels.push(`${s} ${next}`);
          i++;
        } else labels.push(s);
      } else if (s !== f.section) rest.push(s);
    }
    if (!rest.length && f.anchor.attrs["aria-label"]) rest.push(clean(f.anchor.attrs["aria-label"]));
    drafts.push({ f, rest, due, dueText, labels });
  }

  // Course name: the label equal to the drawer's name for that course; else, when the drawer is
  // not in the page, whichever of the first two labels repeats across items (course names do).
  const drawerName = (d: Draft) => courseNames.get(courseIdOf(d.f.course)) ?? null;
  const unmatched = drafts.filter((d) => {
    const name = drawerName(d)?.toLowerCase();
    return !name || !d.rest.some((r) => r.toLowerCase() === name || name.startsWith(`${r.toLowerCase()} `));
  });
  const distinct = (pos: number) => new Set(unmatched.map((d) => d.rest[pos]).filter(Boolean)).size;
  const courseFirst = unmatched.length >= 3 && unmatched.filter((d) => d.rest.length >= 2).length >= 3 && distinct(0) < distinct(1);

  const items: ClassroomWebItem[] = drafts.map((d) => {
    const name = drawerName(d);
    let rest = [...d.rest];
    let courseName: string | null = null;
    const at = name ? rest.findIndex((r) => r.toLowerCase() === name.toLowerCase() || name.toLowerCase().startsWith(`${r.toLowerCase()} `)) : -1;
    if (at >= 0) {
      courseName = rest[at]!;
      rest.splice(at, 1);
    } else if (rest.length >= 2) {
      courseName = courseFirst ? rest[0]! : rest[1]!;
      rest = courseFirst ? rest.slice(1) : [rest[0]!, ...rest.slice(2)];
    }
    const title = rest[0] ?? "Untitled assignment";
    const labelText = d.labels.join(" ").toLowerCase();
    const points = d.labels.map((l) => POINTS_IN.exec(l)).find(Boolean) ?? null;
    let due = d.due;
    // Under a "No due date" heading the item itself may not repeat it.
    if (!due && d.f.section && /^no due date/i.test(d.f.section)) due = { dueAt: null, dateOnly: false };
    const done = list === "done";
    return {
      id: assignmentId(d.f.course, d.f.item),
      courseId: courseIdOf(d.f.course),
      courseName: name ?? courseName ?? "Google Classroom",
      title: title.slice(0, 300),
      link: itemLink(d.f.course, d.f.item),
      list,
      dueText: d.dueText,
      dueAt: due?.dueAt ?? null,
      dueDateOnly: !!due?.dateOnly,
      missing: !done && (list === "missing" || /\bmissing\b/.test(labelText)),
      late: /\blate\b/.test(labelText),
      submissionState: done ? (points || /\b(graded|returned)\b/.test(labelText) ? "RETURNED" : "TURNED_IN") : "NEW",
      assignedGrade: points ? Number(points[1]) : null,
      maxPoints: points ? Number(points[2]) : null,
    };
  });

  const text = textOf(root);
  const emptyState = !items.length && EMPTY_STATE_TEXT.some((re) => re.test(text));
  const courses = [...courseNames].map(([id, name]) => ({ id, name }));
  const recognised = items.length > 0 || emptyState || tabs || courses.length > 0;
  return {
    list,
    recognised,
    reason: recognised ? "" : "no assignment links (…/c/<course>/a/<item>) and no Classroom To-do navigation in the page",
    items,
    courses,
    emptyState,
    account: accountOf(html),
  };
}

// ---------------------------------------------------------------------------
// normalisation
// ---------------------------------------------------------------------------

/** Which list wins when an item shows up in more than one (a page read mid-change). */
const PRECEDENCE: Record<TodoList, number> = { done: 3, missing: 2, assigned: 1 };

/** Merge the three lists into the store's shapes. Courses = the drawer's plus every course an item names. */
export function normalizeClassroomWeb(pages: TodoPage[]): { courses: SchoolCourse[]; assignments: NormalizedAssignment[] } {
  const byId = new Map<string, ClassroomWebItem>();
  for (const page of pages)
    for (const it of page.items) {
      const prev = byId.get(it.id);
      if (!prev) byId.set(it.id, it);
      else {
        const [win, lose] = PRECEDENCE[it.list] > PRECEDENCE[prev.list] ? [it, prev] : [prev, it];
        byId.set(it.id, win.dueText === null && lose.dueText !== null ? { ...win, dueAt: lose.dueAt, dueDateOnly: lose.dueDateOnly, dueText: lose.dueText } : win);
      }
    }
  const courses = new Map<string, SchoolCourse>();
  for (const page of pages) for (const c of page.courses) if (!courses.has(c.id)) courses.set(c.id, { id: c.id, name: c.name });
  for (const it of byId.values()) if (!courses.has(it.courseId)) courses.set(it.courseId, { id: it.courseId, name: it.courseName });
  for (const c of courses.values()) c.link = `${CLASSROOM_ORIGIN}/c/${encodeCourse(c.id)}`;
  const assignments: NormalizedAssignment[] = [...byId.values()].map((it) => ({
    id: it.id,
    courseId: it.courseId,
    courseName: courses.get(it.courseId)?.name ?? it.courseName,
    title: it.title,
    description: null,
    dueAt: it.dueAt,
    ...(it.dueDateOnly ? { dueDateOnly: true } : {}),
    link: it.link,
    maxPoints: it.maxPoints,
    workType: null,
    submissionState: it.submissionState,
    late: it.late,
    missing: it.missing,
    assignedGrade: it.assignedGrade,
    draftGrade: null,
    category: null,
    scoreText: null,
    percent: null,
    letter: null,
    term: null,
    updatedAt: null,
  }));
  return { courses: [...courses.values()], assignments };
}

/** A course id back into its URL form (decimal API ids are base64-encoded in Classroom URLs). */
function encodeCourse(id: string): string {
  return /^\d+$/.test(id) ? Buffer.from(id, "latin1").toString("base64").replace(/=+$/, "") : id;
}
