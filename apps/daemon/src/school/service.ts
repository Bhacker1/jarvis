// The School service: owns the two providers, the sync loop and the reminder
// pass, and builds everything the REST routes, the `school` connector and the
// UI read. Plain code only: no model is ever called from here.
//
// Every side effect is injected (clock, providers, settings, the message
// sender, the WS broadcast), so tests drive the whole thing with fakes and the
// real wiring lives in index.ts.
import type {
  SchoolAssignmentList,
  SchoolClassroomMode,
  SchoolConnectResult,
  SchoolGrades,
  SchoolOverview,
  SchoolSettingsUpdate,
  SchoolSigninResult,
  SchoolSource,
  SchoolSourceState,
  SchoolSourceStatus,
  SchoolStatus,
  SchoolSyncResult,
} from "@jarvis/shared";
import { quietStatus } from "../pulse/quiet";
import { overdueGroups, schoolCounts } from "./derive";
import { type AssignmentFilter, buildGrades, buildOverview, filterAssignments, toWire } from "./format";
import type { SigninOutcome } from "./powerschool";
import { planReminders, type ReminderSource, type ReminderState } from "./reminders";
import { classroomDue, classroomWebDue, nextClassroomSyncAt, nextClassroomWebSyncAt, nextPowerschoolSyncAt, powerschoolDue } from "./schedule";
import { applySchoolSettings, currentTermWindow, portalOrigin, SCHOOL_KEYS, type SchoolSettings } from "./settings";
import { dayKey } from "../pulse/quiet";
import { zonedEpoch } from "./time";
import * as store from "./store";
import { DAY_MS } from "./time";
import { type SchoolProvider, SchoolSyncError } from "./types";

type LogFn = (level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;

/** A source the owner signs in to in a visible window of JARVIS's Chrome profile: PowerSchool, and Classroom in browser mode. */
export interface PowerSchoolLike extends SchoolProvider {
  readonly signinInProgress: boolean;
  signIn(): Promise<SigninOutcome>;
}

export interface SchoolServiceDeps {
  now(): number;
  /** Classroom through the API (OAuth). */
  classroom: SchoolProvider;
  /** Classroom through the owner's To-do pages in JARVIS's browser (classroom-web.ts). */
  classroomWeb: PowerSchoolLike;
  powerschool: PowerSchoolLike;
  settings(): SchoolSettings;
  setSetting(key: string, value: unknown): void;
  /** Deliver one plain-text message to the owner on `channel`; rejects when it could not be delivered. */
  send(channel: string, text: string): Promise<void>;
  /** Can `channel` deliver right now, and if not, why (with the fix). */
  channelStatus(channel: string): Promise<{ ready: boolean; detail: string | null }>;
  /** Tell connected UIs to refetch (WS global kind `school`). */
  broadcast(reason: string): void;
  log: LogFn;
  /** The School Google account slot (integrations/google.ts). */
  classroomAuth: {
    configured(): boolean;
    exchangeCode(code: string): Promise<void>;
    disconnect(): void;
    /** Text for a failed token exchange. */
    describeError(e: unknown): string;
    /** Text for an `error` Google appended to the consent redirect. */
    describeConsentError(error: string, description?: string | null): string;
  };
}

/** Failures the owner fixes by signing in / connecting again (the rest are shown as "Sync failed"). */
const SIGNIN_CODES = new Set(["needs_signin", "insufficient_scopes", "not_connected"]);
/** After a failed delivery, wait this long before trying the reminder channel again. */
export const DELIVERY_RETRY_MS = 10 * 60_000;
/** Dedupe keys older than this are dropped (well past any school year). */
const NOTIFICATION_KEEP_MS = 400 * DAY_MS;
/** Grade changes / new scores the reminder engine looks at. */
const GRADE_WINDOW_MS = 8 * DAY_MS;
export const SCHOOL_OAUTH_START = "/oauth/google/start?account=school";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export class SchoolService {
  private readonly inflight = new Map<SchoolSource, Promise<{ ok: boolean; text: string }>>();
  private ticking = false;
  private remindersRunning = false;
  private deliveryRetryAt = 0;
  private lastDeliveryError: string | null = null;
  private lastPruneAt = 0;
  private signinTask: Promise<void> | null = null;
  private signinSource: SchoolSource | null = null;

  constructor(private readonly deps: SchoolServiceDeps) {}

  /** How Classroom is read: the owner's choice, else the API when it is connected, else the browser. */
  classroomMode(s: SchoolSettings = this.deps.settings()): SchoolClassroomMode {
    if (s.classroomMode) return s.classroomMode;
    return this.deps.classroom.status().state === "needs_setup" ? "browser" : "api";
  }

  private provider(source: SchoolSource, s?: SchoolSettings): SchoolProvider {
    if (source === "powerschool") return this.deps.powerschool;
    return this.classroomMode(s) === "browser" ? this.deps.classroomWeb : this.deps.classroom;
  }

  /** Reads through JARVIS's Chrome profile (only one Chrome may hold it at a time). */
  private usesBrowser(source: SchoolSource, s?: SchoolSettings): boolean {
    return source === "powerschool" || this.classroomMode(s) === "browser";
  }

  /** A visible sign-in window holds the Chrome profile right now. */
  private browserWindowOpen(): boolean {
    return this.deps.powerschool.signinInProgress || this.deps.classroomWeb.signinInProgress;
  }

  // -------------------------------------------------------------------------
  // status
  // -------------------------------------------------------------------------

  private sourceStatus(source: SchoolSource, now: number, s: SchoolSettings): SchoolSourceStatus {
    const provider = this.provider(source, s);
    const mode = source === "classroom" ? this.classroomMode(s) : null;
    const ps = provider.status();
    const st = store.getSyncState(source);
    let state: SchoolSourceState = ps.state;
    let detail = ps.detail;
    let missing = ps.missing;
    if (ps.state === "ready" && st.lastError) {
      if (st.troubleSince !== null) {
        // The last sync hit something only the owner can fix; its text says what to do.
        state = SIGNIN_CODES.has(st.lastErrorCode ?? "") ? "needs_signin" : "error";
        detail = st.lastError;
        missing = [];
      } else if (st.lastSuccessAt === null) {
        state = "error";
        detail = st.lastError;
      }
    }
    const pollable = ps.state === "ready" && !this.blockedOnOwner(source, s);
    const nextSyncAt = !pollable
      ? null
      : mode === "browser"
        ? nextClassroomWebSyncAt({ lastAttemptAt: st.lastAttemptAt, lastSuccessAt: st.lastSuccessAt, failing: st.lastError !== null }, now, s.timezone)
        : source === "classroom"
          ? nextClassroomSyncAt(st.lastAttemptAt, now)
          : nextPowerschoolSyncAt(st.lastAttemptAt, now, s.timezone);
    return {
      id: source,
      label: provider.label,
      state,
      detail,
      missing,
      account: ps.account,
      syncing: this.inflight.has(source),
      lastSuccessAt: st.lastSuccessAt,
      lastAttemptAt: st.lastAttemptAt,
      lastError: st.lastError,
      nextSyncAt,
      ...(source === "powerschool" ? { signinInProgress: this.deps.powerschool.signinInProgress } : {}),
      ...(mode ? { mode, ...(mode === "browser" ? { signinInProgress: this.deps.classroomWeb.signinInProgress } : {}) } : {}),
      courses: st.courses,
      assignments: st.assignments,
    };
  }

  /**
   * The poller does not retry a browser source whose session expired: only the
   * owner's sign-in changes that, and it starts a sync itself. With PowerSchool's
   * automatic renewal switched on the retry is the renewal attempt, so it stays scheduled.
   */
  private blockedOnOwner(source: SchoolSource, s: SchoolSettings): boolean {
    if (!this.usesBrowser(source, s)) return false;
    const st = store.getSyncState(source);
    return st.troubleSince !== null && st.lastErrorCode === "needs_signin" && !(source === "powerschool" && s.autoRenewSession);
  }

  /** The highlighted quarter (null = no filter), in the owner's timezone. */
  termWindow(now: number = this.deps.now(), s: SchoolSettings = this.deps.settings()) {
    return currentTermWindow(s.term, dayKey(now, s.timezone));
  }

  /** Stored work minus anything due before the highlighted quarter began (undated work stays). */
  private inTerm(source: SchoolSource, now: number, s: SchoolSettings = this.deps.settings()): store.StoredAssignment[] {
    const rows = store.listAssignments(source, now);
    const w = this.termWindow(now, s);
    if (!w) return rows;
    const [y, m, d] = w.start.split("-").map(Number);
    const startMs = zonedEpoch(y!, m!, d!, 0, 0, s.timezone);
    return rows.filter((a) => a.dueAt === null || a.dueAt >= startMs);
  }

  /** Rows the "overdue" views are built from: Classroom, or PowerSchool's missing flags while Classroom has never synced. */
  private openWork(now: number): { classroom: store.StoredAssignment[]; powerschool: store.StoredAssignment[]; overdueFrom: store.StoredAssignment[] } {
    const classroom = this.inTerm("classroom", now);
    const powerschool = this.inTerm("powerschool", now);
    const classroomSynced = store.getSyncState("classroom").lastSuccessAt !== null;
    return { classroom, powerschool, overdueFrom: classroomSynced ? classroom : powerschool.filter((a) => a.missing) };
  }

  async status(now: number = this.deps.now()): Promise<SchoolStatus> {
    const s = this.deps.settings();
    const classroom = this.sourceStatus("classroom", now, s);
    const powerschool = this.sourceStatus("powerschool", now, s);
    const work = this.openWork(now);
    const counts = schoolCounts(work.classroom.map(toWire), now, s.timezone, store.listCourses("classroom").length || store.listCourses("powerschool").length);
    if (work.overdueFrom !== work.classroom) counts.overdue = work.overdueFrom.length;
    let channel = { ready: false, detail: null as string | null };
    try {
      channel = await this.deps.channelStatus(s.channel);
    } catch (e) {
      channel = { ready: false, detail: e instanceof Error ? e.message : String(e) };
    }
    return {
      connected: classroom.lastSuccessAt !== null || powerschool.lastSuccessAt !== null,
      classroom,
      powerschool,
      counts,
      reminders: {
        enabled: s.remindersEnabled,
        digestTime: s.digestTime,
        leadHours: s.leadHours,
        tag: s.tag,
        channel: s.channel,
        channelReady: channel.ready,
        channelDetail: channel.ready ? null : channel.detail,
        lastSentAt: store.lastDeliveredAt(),
        lastError: this.lastDeliveryError,
      },
      powerschoolSettings: { url: s.powerschoolUrl, autoRenewSession: s.autoRenewSession, debugCapture: s.debugCapture },
      term: {
        quarter: s.term.quarter,
        start: s.term.start,
        current: this.termWindow(now, s),
        known: Object.entries(s.term.dates).map(([term, v]) => ({ term, begin: v.begin, end: v.end })).sort((a, b) => a.begin.localeCompare(b.begin)),
      },
      timezone: s.timezone,
    };
  }

  grades(now: number = this.deps.now()): SchoolGrades {
    return buildGrades({
      powerschoolCourses: store.listCourses("powerschool"),
      powerschoolAssignments: store.listAssignments("powerschool", now),
      gradeRows: store.gradeHistory("powerschool"),
      classroomCourses: store.listCourses("classroom"),
      classroomAssignments: store.listAssignments("classroom", now),
      recentChanges: store.gradeChangesSince("powerschool", now - 14 * DAY_MS),
      powerschoolConnected: this.deps.powerschool.status().state === "ready",
    });
  }

  async overview(): Promise<SchoolOverview> {
    const now = this.deps.now();
    const status = await this.status(now);
    const work = this.openWork(now);
    const overview = buildOverview(now, status, work.classroom, this.grades(now));
    if (work.overdueFrom !== work.classroom) overview.overdue = overdueGroups(work.overdueFrom.map(toWire));
    return overview;
  }

  /** Assignments of one source (default Classroom, the to-do source), filtered. */
  assignments(filter: AssignmentFilter & { source?: SchoolSource } = {}): SchoolAssignmentList {
    const now = this.deps.now();
    return filterAssignments(this.inTerm(filter.source ?? "classroom", now).map(toWire), filter, now);
  }

  // -------------------------------------------------------------------------
  // sync
  // -------------------------------------------------------------------------

  /** One sync of one source. Concurrent callers share the run that is already in flight. Never rejects. */
  private syncSource(source: SchoolSource): Promise<{ ok: boolean; text: string }> {
    const running = this.inflight.get(source);
    if (running) return running;
    const p = this.doSync(source).finally(() => {
      this.inflight.delete(source);
      this.deps.broadcast("sync_finished");
    });
    this.inflight.set(source, p);
    return p;
  }

  private async doSync(source: SchoolSource): Promise<{ ok: boolean; text: string }> {
    const provider = this.provider(source);
    const st = provider.status();
    // Not connected (or unusable on this machine): skip cleanly, record nothing.
    if (st.state !== "ready") return { ok: true, text: `skipped: ${st.detail}` };
    // The other source's sign-in window holds JARVIS's Chrome profile; this read waits for the next pass.
    const otherWindow = source === "powerschool" ? this.deps.classroomWeb.signinInProgress : this.usesBrowser(source) && this.deps.powerschool.signinInProgress;
    if (otherWindow) return { ok: true, text: "skipped: a sign-in window is open on the Mac; this syncs after it closes" };
    store.markSyncAttempt(source, this.deps.now());
    this.deps.broadcast("sync_started");
    try {
      const data = await provider.sync();
      const delta = store.applySync(source, data, this.deps.now());
      this.deps.log("info", `school: ${source} synced`, { ...delta, warnings: data.warnings.length });
      const what = source === "classroom" ? plural(delta.assignments, "assignment") : plural(delta.assignments, "score row");
      const note = data.warnings.length ? ` (${data.warnings.join(" ")})` : "";
      return { ok: true, text: `synced ${plural(delta.courses, source === "classroom" ? "course" : "class", source === "classroom" ? "courses" : "classes")}, ${what}${note}` };
    } catch (e) {
      const err = e instanceof SchoolSyncError ? e : new SchoolSyncError(`Sync failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 400), "transient", false);
      store.markSyncError(source, this.deps.now(), err.code, err.message, err.needsOwner);
      this.deps.log(err.needsOwner ? "warn" : "info", `school: ${source} sync failed`, { code: err.code, error: err.message });
      return { ok: false, text: err.message };
    }
  }

  /** Manual sync ("Sync now", the school_sync tool): bypasses the poller's throttle, then runs the reminder pass. */
  async sync(which: SchoolSource | "all" = "all"): Promise<SchoolSyncResult> {
    const skip = { ok: true, text: "not requested" };
    const [classroom, powerschool] = await Promise.all([
      which === "powerschool" ? skip : this.syncSource("classroom"),
      which === "classroom" ? skip : this.syncSource("powerschool"),
    ]);
    await this.runReminders();
    return { ok: classroom.ok && powerschool.ok, classroom: classroom.text, powerschool: powerschool.text, status: await this.status() };
  }

  /** One pass of the poller: sync whatever is due, then let the reminder rules look at the clock. */
  async tick(): Promise<void> {
    if (this.ticking) return; // a slow portal read must not stack passes
    this.ticking = true;
    try {
      const now = this.deps.now();
      const s = this.deps.settings();
      const cst = store.getSyncState("classroom");
      const classroomIsDue =
        this.classroomMode(s) === "browser"
          ? !this.browserWindowOpen() && !this.blockedOnOwner("classroom", s) && classroomWebDue({ lastAttemptAt: cst.lastAttemptAt, lastSuccessAt: cst.lastSuccessAt, failing: cst.lastError !== null }, now, s.timezone)
          : classroomDue(cst.lastAttemptAt, now);
      if (classroomIsDue && this.provider("classroom", s).status().state === "ready") {
        await this.syncSource("classroom");
      }
      const ps = this.deps.powerschool;
      if (ps.status().state === "ready" && !this.browserWindowOpen() && !this.blockedOnOwner("powerschool", s) && powerschoolDue(store.getSyncState("powerschool").lastAttemptAt, now, s.timezone)) {
        await this.syncSource("powerschool");
      }
      await this.runReminders();
      if (now - this.lastPruneAt > DAY_MS) {
        this.lastPruneAt = now;
        store.pruneNotifications(now - NOTIFICATION_KEEP_MS);
      }
    } catch (e) {
      this.deps.log("error", "school: poller pass failed", { error: e instanceof Error ? e.message : String(e) });
    } finally {
      this.ticking = false;
    }
  }

  // -------------------------------------------------------------------------
  // reminders
  // -------------------------------------------------------------------------

  private reminderSource(source: SchoolSource): ReminderSource {
    const st = store.getSyncState(source);
    return {
      synced: st.lastSuccessAt !== null,
      seeded: st.seededAt !== null,
      courses: st.courses,
      trouble: st.troubleSince !== null && st.lastError ? { code: st.lastErrorCode ?? "error", since: st.troubleSince, message: st.lastError } : null,
    };
  }

  /** Everything the pure reminder engine needs, read from the store at `now`. */
  reminderState(now: number = this.deps.now(), s: SchoolSettings = this.deps.settings()): ReminderState {
    const powerschool = this.inTerm("powerschool", now, s);
    return {
      now,
      tz: s.timezone,
      enabled: s.remindersEnabled,
      quiet: quietStatus({ quietStart: s.quietStart, quietEnd: s.quietEnd, quietUntil: s.quietUntil, timezone: s.timezone }, now).quiet,
      tag: s.tag,
      leadHours: s.leadHours,
      digestTime: s.digestTime,
      classroom: this.reminderSource("classroom"),
      powerschool: this.reminderSource("powerschool"),
      assignments: this.inTerm("classroom", now, s).map((a) => ({ id: a.id, courseId: a.courseId, courseName: a.courseName, title: a.title, dueAt: a.dueAt, link: a.link, status: a.status })),
      gradeChanges: store.gradeChangesSince("powerschool", now - GRADE_WINDOW_MS).map((g) => ({
        id: g.id,
        courseName: g.courseName,
        term: g.term,
        oldLetter: g.prevLetter,
        oldPercent: g.prevPercent,
        newLetter: g.letter,
        newPercent: g.percent,
        at: g.fetchedAt,
      })),
      newScores: powerschool
        .filter((a) => a.scorePostedAt !== null && now - a.scorePostedAt <= GRADE_WINDOW_MS)
        .map((a) => ({ id: a.id, courseName: a.courseName, title: a.title, scoreText: a.scoreText ?? null, percent: a.percent ?? null, letter: a.letter ?? null, postedAt: a.scorePostedAt! })),
      powerschoolMissing: powerschool.filter((a) => a.missing).length,
      sent: store.notificationKeys(),
      lastDigestAt: store.lastRecordedAt("digest"),
    };
  }

  /**
   * Plan and deliver. A message's dedupe keys are recorded only once it was
   * really delivered, so a failed delivery is retried on a later pass (after
   * DELIVERY_RETRY_MS) and re-derived from what is true then. With reminders
   * switched off the plan is recorded without sending, so switching them back
   * on never floods.
   */
  async runReminders(): Promise<{ sent: number; recorded: number }> {
    const out = { sent: 0, recorded: 0 };
    if (this.remindersRunning) return out;
    this.remindersRunning = true;
    try {
      const now = this.deps.now();
      const s = this.deps.settings();
      const plan = planReminders(this.reminderState(now, s));
      if (plan.silent.length) {
        store.markNotified(plan.silent, now, false);
        out.recorded += plan.silent.length;
      }
      if (!plan.messages.length) return out;
      if (!s.remindersEnabled) {
        for (const m of plan.messages) {
          store.markNotified(m.keys, now, false);
          for (const src of m.seeds) store.markSeeded(src, now);
          out.recorded += m.keys.length;
        }
        return out;
      }
      if (now < this.deliveryRetryAt) return out;
      for (const m of plan.messages) {
        try {
          await this.deps.send(s.channel, m.text);
        } catch (e) {
          this.lastDeliveryError = (e instanceof Error ? e.message : String(e)).slice(0, 300);
          this.deliveryRetryAt = now + DELIVERY_RETRY_MS;
          this.deps.log("warn", "school: reminder not delivered; will retry", { channel: s.channel, kind: m.kind, error: this.lastDeliveryError });
          break; // keep the order; nothing after this one is recorded either
        }
        store.markNotified(m.keys, now, true);
        for (const src of m.seeds) store.markSeeded(src, now);
        this.lastDeliveryError = null;
        this.deliveryRetryAt = 0;
        out.sent++;
      }
      if (out.sent || this.lastDeliveryError) this.deps.broadcast("reminders");
      return out;
    } finally {
      this.remindersRunning = false;
    }
  }

  /** One tagged test message to the reminder channel (the School page's "Send test message"). */
  async testReminder(): Promise<{ ok: boolean; error?: string }> {
    const s = this.deps.settings();
    try {
      await this.deps.send(s.channel, `${s.tag}\nTest message. School reminders will arrive in this chat.`);
      this.lastDeliveryError = null;
      this.deliveryRetryAt = 0;
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  // -------------------------------------------------------------------------
  // connections
  // -------------------------------------------------------------------------

  /** Where the browser has to go to connect the school Google account (null = setup incomplete). */
  classroomConnect(): SchoolConnectResult {
    if (!this.deps.classroomAuth.configured()) {
      return { url: null, message: "Google OAuth client not configured. Add the client ID and secret in Settings → Google first, then press Connect again." };
    }
    return { url: SCHOOL_OAUTH_START, message: "Sign in with your school Google account in the window that opens (on the Mac that runs JARVIS)." };
  }

  /** OAuth callback, success path: store the tokens, then read Classroom in the background. */
  async completeClassroomConnect(code: string): Promise<void> {
    try {
      await this.deps.classroomAuth.exchangeCode(code);
    } catch (e) {
      const text = this.deps.classroomAuth.describeError(e);
      this.deps.setSetting(SCHOOL_KEYS.classroomConnectError, text);
      this.deps.broadcast("classroom_connect_failed");
      throw new Error(text);
    }
    this.deps.setSetting(SCHOOL_KEYS.classroomConnectError, null);
    // Connecting the API is an explicit choice of how Classroom is read.
    this.deps.setSetting(SCHOOL_KEYS.classroomMode, "api");
    this.deps.broadcast("classroom_connected");
    void this.sync("classroom").catch((e) => this.deps.log("warn", "school: first Classroom sync failed", { error: e instanceof Error ? e.message : String(e) }));
  }

  /** OAuth callback, error path: keep the actionable text for the School page and return it. */
  failClassroomConnect(error: string, description?: string | null): string {
    const text = this.deps.classroomAuth.describeConsentError(error, description);
    this.deps.setSetting(SCHOOL_KEYS.classroomConnectError, text);
    this.deps.broadcast("classroom_connect_failed");
    return text;
  }

  async disconnectClassroom(): Promise<SchoolStatus> {
    const wasApi = this.classroomMode() === "api";
    this.deps.classroomAuth.disconnect();
    // The synced rows belong to whichever mode is reading Classroom; keep them when that is the browser.
    if (wasApi) store.purgeSource("classroom");
    this.deps.setSetting(SCHOOL_KEYS.classroomConnectError, null);
    this.deps.broadcast("classroom_disconnected");
    return this.status();
  }

  /**
   * Open the portal in a visible Chrome window on the Mac and return at once;
   * the owner finishes single sign-on there. When the grades page loads the
   * source is marked connected and synced (watch `status.powerschool`).
   */
  async powerschoolSignin(): Promise<SchoolSigninResult> {
    return this.browserSignin("powerschool");
  }

  /**
   * Classroom browser mode: open classroom.google.com in a visible Chrome window
   * on the Mac and return at once; the owner signs in there (school SSO and any
   * Google check, by hand). When a To-do page loads, browser mode is chosen,
   * marked connected and synced (watch `status.classroom`).
   */
  async classroomBrowserSignin(): Promise<SchoolSigninResult> {
    return this.browserSignin("classroom");
  }

  /** One visible window at a time, and never while a headless read is using the same Chrome profile. */
  private async browserSignin(source: SchoolSource): Promise<SchoolSigninResult> {
    const p = source === "powerschool" ? this.deps.powerschool : this.deps.classroomWeb;
    const label = source === "powerschool" ? "PowerSchool" : "Google Classroom";
    const other: SchoolSource = source === "powerschool" ? "classroom" : "powerschool";
    const st = p.status();
    const refuse = async (message: string): Promise<SchoolSigninResult> => ({ started: false, message, status: await this.status() });
    if (st.state === "unavailable") return refuse(st.detail);
    if (p.signinInProgress || (this.signinTask && this.signinSource === source)) return refuse(`A ${label} sign-in window is already open on the Mac. Finish signing in there.`);
    if (this.signinTask || this.browserWindowOpen()) return refuse("Another sign-in window is already open on the Mac (JARVIS's browser holds one at a time). Finish that one first.");
    if (this.inflight.has(source) && this.usesBrowser(source)) return refuse(`A ${label} sync is running. Try again in a minute.`);
    if (this.inflight.has(other) && this.usesBrowser(other)) return refuse(`A ${other === "powerschool" ? "PowerSchool" : "Google Classroom"} sync is reading through JARVIS's browser. Try again in a minute.`);
    this.signinSource = source;
    this.signinTask = (async () => {
      try {
        const outcome = await p.signIn();
        this.deps.log(outcome.ok ? "info" : "warn", `school: ${label} sign-in finished`, { ok: outcome.ok, detail: outcome.message });
        if (outcome.ok) {
          if (source === "powerschool") this.deps.setSetting(SCHOOL_KEYS.powerschoolConnected, true);
          else {
            this.deps.setSetting(SCHOOL_KEYS.classroomBrowserConnected, true);
            this.deps.setSetting(SCHOOL_KEYS.classroomMode, "browser");
          }
          await this.sync(source);
        }
      } catch (e) {
        this.deps.log("warn", `school: ${label} sign-in failed`, { error: e instanceof Error ? e.message : String(e) });
      } finally {
        this.signinTask = null;
        this.signinSource = null;
        this.deps.broadcast(`${source}_signin_finished`);
      }
    })();
    this.deps.broadcast(`${source}_signin_started`);
    return {
      started: true,
      message:
        source === "powerschool"
          ? "A Chrome window is opening on the Mac. Sign in there with your school account; JARVIS never sees your password. This page updates when it is done."
          : "A Chrome window is opening on the Mac at classroom.google.com. Sign in there with your school Google account (through your school's sign-in page, and answer any Google check yourself); JARVIS never sees your password. This page updates when it is done.",
      status: await this.status(),
    };
  }

  /** Forget the browser sign-in to Classroom (and, in browser mode, its synced work). The Google session itself stays in JARVIS's Chrome profile. */
  async disconnectClassroomBrowser(): Promise<SchoolStatus> {
    const wasBrowser = this.classroomMode() === "browser";
    this.deps.setSetting(SCHOOL_KEYS.classroomBrowserConnected, false);
    this.deps.setSetting(SCHOOL_KEYS.classroomBrowserAccount, null);
    if (wasBrowser) store.purgeSource("classroom");
    this.deps.broadcast("classroom_disconnected");
    return this.status();
  }

  /** Resolves when the sign-in started by powerschoolSignin() has finished (tests, shutdown). */
  async signinSettled(): Promise<void> {
    await this.signinTask;
  }

  async disconnectPowerschool(): Promise<SchoolStatus> {
    this.deps.setSetting(SCHOOL_KEYS.powerschoolConnected, false);
    store.purgeSource("powerschool");
    this.deps.broadcast("powerschool_disconnected");
    return this.status();
  }

  /** Apply PUT /api/school/settings. Moving the portal to another address means signing in again. */
  async updateSettings(update: SchoolSettingsUpdate): Promise<SchoolStatus> {
    const before = this.deps.settings().powerschoolUrl;
    const modeBefore = this.classroomMode();
    applySchoolSettings(update, this.deps.setSetting);
    // Switching how Classroom is read: refresh from the new way at once (its status replaces the old one's errors).
    if (this.classroomMode() !== modeBefore && this.provider("classroom").status().state === "ready") {
      void this.sync("classroom").catch((e) => this.deps.log("warn", "school: Classroom sync after a mode change failed", { error: e instanceof Error ? e.message : String(e) }));
    }
    const after = update.powerschool?.url !== undefined ? portalOrigin(update.powerschool.url) : before;
    if (after && after !== before) {
      this.deps.setSetting(SCHOOL_KEYS.powerschoolConnected, false);
      store.purgeSource("powerschool");
    }
    this.deps.broadcast("settings");
    return this.status();
  }
}
