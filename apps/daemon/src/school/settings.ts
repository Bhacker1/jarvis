// School module settings (flat dotted keys in `settings`, like the rest of the
// daemon). Everything is read through schoolSettings() so malformed values fall
// back to safe defaults instead of breaking the poller.
import type { SchoolSettingsUpdate } from "@jarvis/shared";
import { getSetting, setSetting } from "../db/repo";
import { formatHHMM, parseHHMM } from "../pulse/quiet";

export const DEFAULT_POWERSCHOOL_URL = "https://oldsaybrookschools.powerschool.com";
export const DEFAULT_SCHOOL_TAG = "🎓 SCHOOL";
export const DEFAULT_LEAD_HOURS: readonly number[] = [24, 2];
export const DEFAULT_DIGEST_TIME = "15:30";

export const SCHOOL_KEYS = {
  /** Portal address; only its origin is used and only that origin is ever navigated to. */
  powerschoolUrl: "school.powerschool.url",
  /** True once a sign-in was verified; false after "Disconnect". Not a credential. */
  powerschoolConnected: "school.powerschool.connected",
  /** Opt-in: on an expired session press the portal's own SSO button (default false). */
  autoRenewSession: "school.powerschool.autoRenewSession",
  /** Save fetched portal HTML under <dataDir>/school-debug (default false). */
  debugCapture: "school.powerschool.debugCapture",
  /** "auto" | "Q1".."Q4": which quarter the School page treats as current. */
  termQuarter: "school.term.quarter",
  /** Optional manual start date (YYYY-MM-DD) overriding the quarter's dates. */
  termStart: "school.term.start",
  /** Quarter dates learned from PowerSchool: { Q2: { begin, end } }. */
  termDates: "school.term.dates",
  tag: "school.telegram.tag",
  remindersEnabled: "school.reminders.enabled",
  leadHours: "school.reminders.leadHours",
  digestTime: "school.reminders.digestTime",
  /** Channel reminders go to (default "telegram"). */
  channel: "school.reminders.channel",
  /** Last failure of the School Google consent round-trip, shown on the School page (null when fine). */
  classroomConnectError: "school.classroom.connectError",
  /** "api" | "browser": how Classroom is read. Unset = the API when it is connected, else the browser. */
  classroomMode: "school.classroom.mode",
  /** True once a browser sign-in to Classroom was verified; false after "Disconnect". Not a credential. */
  classroomBrowserConnected: "school.classroom.browser.connected",
  /** The Google account the To-do page showed (display only). */
  classroomBrowserAccount: "school.classroom.browser.account",
} as const;

export interface SchoolSettings {
  /** Normalised portal origin, e.g. "https://oldsaybrookschools.powerschool.com". */
  powerschoolUrl: string;
  powerschoolConnected: boolean;
  autoRenewSession: boolean;
  /** Save fetched pages (PowerSchool, Classroom browser mode) under <dataDir>/school-debug. */
  debugCapture: boolean;
  /** The owner's explicit choice; null = automatic (see SchoolService.classroomMode). */
  classroomMode: "api" | "browser" | null;
  classroomBrowserConnected: boolean;
  classroomBrowserAccount: string | null;
  term: { quarter: string; start: string | null; dates: Record<string, { begin: string; end: string }> };
  tag: string;
  remindersEnabled: boolean;
  /** Hours before due, descending, de-duplicated. */
  leadHours: number[];
  /** "HH:MM" local. */
  digestTime: string;
  channel: string;
  timezone: string;
  quietStart: string;
  quietEnd: string;
  quietUntil: number | null;
}

type Getter = <T>(key: string, fallback: T) => T;

function systemTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** https origin of a portal address ("…/public/home.html" is accepted and trimmed), or null when unusable. */
export function portalOrigin(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`);
    if (u.protocol !== "https:" || !u.hostname.includes(".") || u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function normalizeLeadHours(raw: unknown): number[] {
  const list = Array.isArray(raw) ? raw : [];
  const hours = [...new Set(list.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0 && n <= 336))];
  hours.sort((a, b) => b - a);
  return hours.slice(0, 6);
}

function bool(v: unknown, fallback: boolean): boolean {
  if (typeof v === "boolean") return v;
  if (v === 1 || v === "true") return true;
  if (v === 0 || v === "false") return false;
  return fallback;
}

export function schoolSettings(get: Getter = getSetting): SchoolSettings {
  const rawLead = get<unknown>(SCHOOL_KEYS.leadHours, null);
  // An explicit empty list means "no due-soon nudges"; anything malformed means the default.
  const leadHours = Array.isArray(rawLead) ? normalizeLeadHours(rawLead) : [...DEFAULT_LEAD_HOURS];
  const digestMin = parseHHMM(get<string | null>(SCHOOL_KEYS.digestTime, null));
  const tag = get<unknown>(SCHOOL_KEYS.tag, null);
  const channel = get<unknown>(SCHOOL_KEYS.channel, null);
  const quietUntil = get<unknown>("pulse.quietUntil", null);
  const mode = get<unknown>(SCHOOL_KEYS.classroomMode, null);
  const account = get<unknown>(SCHOOL_KEYS.classroomBrowserAccount, null);
  return {
    powerschoolUrl: portalOrigin(get<unknown>(SCHOOL_KEYS.powerschoolUrl, null)) ?? DEFAULT_POWERSCHOOL_URL,
    powerschoolConnected: bool(get<unknown>(SCHOOL_KEYS.powerschoolConnected, false), false),
    autoRenewSession: bool(get<unknown>(SCHOOL_KEYS.autoRenewSession, false), false),
    debugCapture: bool(get<unknown>(SCHOOL_KEYS.debugCapture, false), false),
    classroomMode: mode === "api" || mode === "browser" ? mode : null,
    classroomBrowserConnected: bool(get<unknown>(SCHOOL_KEYS.classroomBrowserConnected, false), false),
    classroomBrowserAccount: typeof account === "string" && account.includes("@") ? account.slice(0, 200) : null,
    term: readTerm(get),
    tag: typeof tag === "string" && tag.trim() ? tag.trim().slice(0, 40) : DEFAULT_SCHOOL_TAG,
    remindersEnabled: bool(get<unknown>(SCHOOL_KEYS.remindersEnabled, true), true),
    leadHours,
    digestTime: digestMin === null ? DEFAULT_DIGEST_TIME : formatHHMM(digestMin),
    channel: typeof channel === "string" && channel.trim() ? channel.trim() : "telegram",
    timezone: String(get<unknown>("timezone", null) || systemTimezone()),
    quietStart: String(get<unknown>("pulse.quietStart", "23:00")),
    quietEnd: String(get<unknown>("pulse.quietEnd", "07:30")),
    quietUntil: typeof quietUntil === "number" && Number.isFinite(quietUntil) ? quietUntil : null,
  };
}

/** Apply a validated PUT /api/school/settings body. Throws on an unusable portal URL. */
export function applySchoolSettings(u: SchoolSettingsUpdate, set: (key: string, value: unknown) => void = setSetting): void {
  const r = u.reminders;
  if (r) {
    if (r.enabled !== undefined) set(SCHOOL_KEYS.remindersEnabled, r.enabled);
    if (r.digestTime !== undefined) set(SCHOOL_KEYS.digestTime, r.digestTime);
    if (r.leadHours !== undefined) set(SCHOOL_KEYS.leadHours, normalizeLeadHours(r.leadHours));
    if (r.tag !== undefined) set(SCHOOL_KEYS.tag, r.tag);
  }
  const p = u.powerschool;
  if (p) {
    if (p.url !== undefined) {
      const origin = portalOrigin(p.url);
      if (!origin) throw new Error("PowerSchool address must be an https URL, e.g. https://oldsaybrookschools.powerschool.com");
      set(SCHOOL_KEYS.powerschoolUrl, origin);
    }
    if (p.autoRenewSession !== undefined) set(SCHOOL_KEYS.autoRenewSession, p.autoRenewSession);
    if (p.debugCapture !== undefined) set(SCHOOL_KEYS.debugCapture, p.debugCapture);
  }
  if (u.classroom?.mode !== undefined) set(SCHOOL_KEYS.classroomMode, u.classroom.mode);
  const t = u.term;
  if (t) {
    if (t.quarter !== undefined) set(SCHOOL_KEYS.termQuarter, t.quarter);
    if (t.start !== undefined) set(SCHOOL_KEYS.termStart, t.start);
  }
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const QUARTERS = ["Q1", "Q2", "Q3", "Q4"];

function readTerm(get: Getter): SchoolSettings["term"] {
  const q = get<unknown>(SCHOOL_KEYS.termQuarter, "auto");
  const start = get<unknown>(SCHOOL_KEYS.termStart, null);
  const raw = get<unknown>(SCHOOL_KEYS.termDates, null);
  const dates: Record<string, { begin: string; end: string }> = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const b = (v as { begin?: unknown })?.begin, e = (v as { end?: unknown })?.end;
      if (typeof b === "string" && typeof e === "string" && DAY.test(b) && DAY.test(e)) dates[k] = { begin: b, end: e };
    }
  }
  return {
    quarter: typeof q === "string" && QUARTERS.includes(q) ? q : "auto",
    start: typeof start === "string" && DAY.test(start) ? start : null,
    dates,
  };
}

/**
 * The quarter the School page highlights. Work due before `start` is treated as a past
 * quarter's and left out of due/overdue views, counts and reminders. Null = no filter.
 */
export function currentTermWindow(term: SchoolSettings["term"], today: string): { label: string; start: string; end: string | null } | null {
  const pick = (q: string) => (term.dates[q] ? { label: q, start: term.dates[q]!.begin, end: term.dates[q]!.end } : null);
  let w: { label: string; start: string; end: string | null } | null = null;
  if (term.quarter !== "auto") w = pick(term.quarter);
  else {
    const qs = QUARTERS.filter((q) => term.dates[q]);
    const running = qs.find((q) => term.dates[q]!.begin <= today && today <= term.dates[q]!.end);
    const ended = qs.filter((q) => term.dates[q]!.end < today).at(-1);
    w = pick(running ?? ended ?? qs[0] ?? "");
  }
  if (term.start) return { label: w?.label ?? (term.quarter === "auto" ? "Custom" : term.quarter), start: term.start, end: w?.end ?? null };
  return w;
}
