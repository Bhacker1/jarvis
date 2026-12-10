// Google Classroom in BROWSER mode: a second way to fill the "classroom"
// source, for schools whose Google Workspace blocks third-party OAuth apps
// (so the Classroom API connector in classroom.ts cannot connect). It works
// like the PowerSchool provider: the owner signs in ONCE, by hand, in a
// visible window of JARVIS's own Chrome profile (school SSO and any Google
// check included); syncs then read the student To-do pages he can already see
// in a headless tab of their own.
//
// Safety rules enforced here:
//   • only https://classroom.google.com pages are ever opened (assertClassroomUrl),
//     and the DOM is read only while the tab is on Classroom. A sign-in page
//     or a "verify it's you" challenge stops the sync with needs_signin; this
//     module never types into, clicks on or scripts those pages.
//   • read-only: page loads, scrolling and DOM reads. The only clicks are the
//     disclosure controls that open collapsed To-do sections (see
//     EXPAND_SECTIONS in powerschool.ts), never an action on an assignment.
//   • no cookies or tokens are read, and no Google API (public or internal) is
//     called with the browser's session. Only rendered pages are read.
//   • polite: one tab, at least 1.5 s between page loads and scroll rounds; the
//     service schedules auto-syncs at most every 2 h between 06:00 and 22:00.
//   • rendered HTML reaches disk only with debug capture on, under the data dir.
import { CLASSROOM_ORIGIN, classifyClassroomPage, normalizeClassroomWeb, parseTodoPage, type TodoList, type TodoPage } from "./classroom-web-parse";
import { captureHtml, type PortalBrowser, type PortalTab, type SigninOutcome } from "./powerschool";
import type { ProviderStatus, SchoolProvider, SchoolSyncData } from "./types";
import { SchoolSyncError } from "./types";

export { CLASSROOM_ORIGIN };

/** The student To-do lists, read in this order. Change the paths here if Google moves them. */
export const TODO_PAGES: readonly { list: TodoList; path: string; label: string }[] = [
  { list: "assigned", path: "/u/0/a/not-turned-in/all", label: "Assigned" },
  { list: "missing", path: "/u/0/a/missing/all", label: "Missing" },
  { list: "done", path: "/u/0/a/turned-in/all", label: "Done" },
];

/** Never less than this between two page loads or scroll rounds. */
export const MIN_POLITE_MS = 1500;
const DEFAULT_POLITE_MS = 2000;
/** The app renders after load: poll this often, this many times, for the list to appear. */
const SETTLE_POLL_MS = 750;
const SETTLE_POLLS = 16;
/** Lazily loaded lists: at most this many scroll rounds per page. */
export const MAX_SCROLL_ROUNDS = 10;
const DEBUG_PREFIX = "classroom-";

export const SIGNIN_HINT = "Open the School page and press Sign in with browser on the Google Classroom card";
export const CLASSROOM_LAYOUT_ERROR = "Google Classroom To-do page not recognised";

/** Refuse anything that is not an https page of classroom.google.com. */
export function assertClassroomUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new SchoolSyncError(`Refusing to open "${url.slice(0, 80)}": not a valid address.`, "layout");
  }
  if (u.protocol !== "https:" || u.origin !== CLASSROOM_ORIGIN || u.username || u.password) {
    throw new SchoolSyncError(`Refusing to open ${u.origin}${u.pathname}: only ${CLASSROOM_ORIGIN}/… is allowed.`, "layout");
  }
  return u.toString();
}

export interface ClassroomWebConfig {
  /** A browser sign-in was verified at some point (not a credential). */
  connected: boolean;
  /** Shared with PowerSchool: save rendered pages under <dataDir>/school-debug. */
  debugCapture: boolean;
  timezone: string;
  /** The Google account the To-do page showed last time (display only). */
  account: string | null;
}

export interface ClassroomWebDeps {
  browser: PortalBrowser;
  config: () => ClassroomWebConfig;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** JARVIS data dir; debug captures go to <dataDir>/school-debug/classroom-*.html. */
  dataDir: string;
  log?: (level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
  /** The signed-in account seen in the page (remembered for the School page). */
  onAccount?: (email: string) => void;
  /** Pause between page loads and scroll rounds; never below MIN_POLITE_MS. */
  politeDelayMs?: number;
  /** How long the owner has to finish signing in. */
  signinTimeoutMs?: number;
}

type ReadList = { page: TodoPage; html: string; truncated: boolean };

export class ClassroomWebProvider implements SchoolProvider {
  readonly id = "classroom" as const;
  readonly label = "Google Classroom";
  private signingIn = false;

  constructor(private readonly deps: ClassroomWebDeps) {}

  get signinInProgress(): boolean {
    return this.signingIn;
  }

  status(): ProviderStatus {
    const cfg = this.deps.config();
    const why = this.deps.browser.unavailable();
    if (why) return { state: "unavailable", detail: why, missing: ["Install Google Chrome on this Mac."], account: null };
    if (!cfg.connected) {
      return {
        state: "needs_setup",
        detail: "Not signed in to Google Classroom in JARVIS's browser yet.",
        missing: [`${SIGNIN_HINT}; a Chrome window opens on this Mac. Sign in there with your school Google account through your school's usual sign-in page (JARVIS never sees your password).`],
        account: null,
      };
    }
    return {
      state: "ready",
      detail: `Signed in through JARVIS's browser${cfg.account ? ` as ${cfg.account}` : ""}; your To-do lists are read, nothing in Classroom is changed.`,
      missing: [],
      account: cfg.account ?? "classroom.google.com",
    };
  }

  private log(level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) {
    this.deps.log?.(level, msg, extra);
  }

  private capture(name: string, html: string) {
    if (!this.deps.config().debugCapture) return;
    const file = captureHtml(this.deps.dataDir, name, html, this.deps.now(), DEBUG_PREFIX);
    if (file) this.log("info", "saved Classroom HTML for debugging", { file });
  }

  private get politeMs(): number {
    return Math.max(MIN_POLITE_MS, this.deps.politeDelayMs ?? DEFAULT_POLITE_MS);
  }

  private signinError(p: { kind: string; reason: string }, during = ""): SchoolSyncError {
    if (p.kind === "challenge") {
      return new SchoolSyncError(
        `Google wants to verify it's you before showing Classroom${during} (${p.reason}). JARVIS never answers these checks: ${SIGNIN_HINT} and finish Google's check yourself in the window.`,
        "needs_signin",
      );
    }
    return new SchoolSyncError(`Google Classroom session expired${during} (${p.reason}). ${SIGNIN_HINT} and sign in again.`, "needs_signin");
  }

  /** The tab's page, read only while it is on Classroom; a sign-in page or challenge throws needs_signin. */
  private async read(tab: PortalTab, during = ""): Promise<string> {
    const url = await tab.url();
    const byUrl = classifyClassroomPage(url);
    if (byUrl.kind === "signin" || byUrl.kind === "challenge") throw this.signinError(byUrl, during);
    const html = await tab.html();
    const page = classifyClassroomPage(url, html);
    if (page.kind === "signin" || page.kind === "challenge") throw this.signinError(page, during);
    return html;
  }

  /** Open one To-do list, wait for the app to render it, open collapsed sections and scroll until it stops growing. */
  private async readList(tab: PortalTab, list: (typeof TODO_PAGES)[number], first: boolean): Promise<ReadList> {
    const cfg = this.deps.config();
    if (!first) await this.deps.sleep(this.politeMs);
    await tab.navigate(assertClassroomUrl(`${CLASSROOM_ORIGIN}${list.path}`));
    const parse = (html: string) => parseTodoPage(html, list.list, this.deps.now(), cfg.timezone);
    let html = "";
    let page = parse("");
    for (let i = 0; i < SETTLE_POLLS; i++) {
      await this.deps.sleep(SETTLE_POLL_MS);
      html = await this.read(tab);
      page = parse(html);
      if (page.items.length || page.emptyState) break;
    }
    let truncated = false;
    if (page.recognised && (tab.scrollToEnd || tab.expandSections)) {
      truncated = true;
      for (let round = 0; round < MAX_SCROLL_ROUNDS; round++) {
        const before = page.items.length;
        const opened = (await tab.expandSections?.().catch(() => 0)) ?? 0;
        await tab.scrollToEnd?.().catch(() => {});
        await this.deps.sleep(this.politeMs);
        html = await this.read(tab, " during the sync");
        page = parse(html);
        if (page.items.length === before && !opened) {
          truncated = false;
          break;
        }
      }
    }
    this.capture(list.list, html);
    return { page, html, truncated };
  }

  async sync(): Promise<SchoolSyncData> {
    const st = this.status();
    if (st.state !== "ready") throw new SchoolSyncError(st.detail, st.state === "unavailable" ? "unavailable" : "not_connected");
    if (this.signingIn) throw new SchoolSyncError("A Google Classroom sign-in window is open; sync will run when it closes.", "transient", false);
    const cfg = this.deps.config();
    try {
      return await this.deps.browser.withTab(async (tab) => {
        const pages: TodoPage[] = [];
        const warnings: string[] = [];
        let confident = true;
        for (const [i, list] of TODO_PAGES.entries()) {
          const r = await this.readList(tab, list, i === 0);
          if (!r.page.recognised) {
            throw new SchoolSyncError(
              `${CLASSROOM_LAYOUT_ERROR} (${list.label}: ${r.page.reason}). ${cfg.debugCapture ? `The page was saved under school-debug/${DEBUG_PREFIX}… in the JARVIS data folder` : "Turn on \"save fetched pages for debugging\" on the School page and sync again"} so the parser can be adjusted (docs/SCHOOL.md → Google Classroom in browser mode).`,
              "layout",
            );
          }
          if (r.truncated) {
            confident = false;
            warnings.push(`${list.label}: the list was still growing after ${MAX_SCROLL_ROUNDS} scroll rounds; ${r.page.items.length} items read.`);
          } else if (!r.page.items.length && !r.page.emptyState) {
            confident = false;
            warnings.push(`${list.label}: no items and no "nothing here" message, so nothing was marked as removed this time.`);
          }
          pages.push(r.page);
        }
        const account = pages.map((p) => p.account).find((a): a is string => !!a);
        if (account && account !== cfg.account) {
          try {
            this.deps.onAccount?.(account);
          } catch {
            /* display only */
          }
        }
        const { courses, assignments } = normalizeClassroomWeb(pages);
        this.log("info", "classroom (browser) sync read", { courses: courses.length, assignments: assignments.length, perList: pages.map((p) => p.items.length), confident });
        // Only a complete read may mark work as removed (or courses as gone).
        return { courses, assignments, grades: [], complete: confident ? courses.map((c) => ({ courseId: c.id })) : [], warnings, ...(confident ? {} : { coursesPartial: true }) };
      });
    } catch (e) {
      if (e instanceof SchoolSyncError) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      throw new SchoolSyncError(`Could not read Google Classroom in JARVIS's browser (${msg.slice(0, 200)}); it will be retried.`, "transient", false);
    }
  }

  /**
   * Open Classroom in a VISIBLE window and wait for the owner to sign in
   * (school SSO, Google's checks: all by hand). Verified by a To-do page
   * loading on classroom.google.com. Resolves when the window has closed
   * again. Never throws.
   */
  async signIn(): Promise<SigninOutcome> {
    const why = this.deps.browser.unavailable();
    if (why) return { ok: false, message: why };
    if (this.signingIn) return { ok: false, message: "A Google Classroom sign-in window is already open on the Mac." };
    const cfg = this.deps.config();
    const deadline = this.deps.now() + (this.deps.signinTimeoutMs ?? 5 * 60_000);
    const start = assertClassroomUrl(`${CLASSROOM_ORIGIN}${TODO_PAGES[0]!.path}`);
    this.signingIn = true;
    try {
      return await this.deps.browser.withVisibleTab(async (tab): Promise<SigninOutcome> => {
        // Signed out, Classroom sends this to Google's sign-in (and on to the school's SSO); the owner takes it from there.
        await tab.navigate(start);
        let onClassroom = 0;
        let reopened = false;
        while (this.deps.now() < deadline) {
          await this.deps.sleep(1500);
          const url = await tab.url();
          const byUrl = classifyClassroomPage(url);
          if (byUrl.kind === "signin" || byUrl.kind === "challenge") {
            onClassroom = 0;
            continue; // the owner is signing in or answering Google's check; this window is theirs
          }
          const html = await tab.html();
          const kind = classifyClassroomPage(url, html).kind;
          if (kind === "signin" || kind === "challenge") continue;
          onClassroom++;
          if (kind !== "todo") {
            // Back on Classroom but on its home page: open the To-do list once.
            if (onClassroom >= 3 && !reopened) {
              reopened = true;
              await tab.navigate(start);
            }
            continue;
          }
          const page = parseTodoPage(html, "assigned", this.deps.now(), cfg.timezone);
          if (!page.recognised && onClassroom < 6) continue; // still rendering
          this.capture("signin", html);
          if (page.account) {
            try {
              this.deps.onAccount?.(page.account);
            } catch {
              /* display only */
            }
          }
          const who = page.account ? ` as ${page.account}` : "";
          return {
            ok: true,
            message: page.recognised
              ? `Signed in to Google Classroom${who}; ${page.items.length} assignment${page.items.length === 1 ? "" : "s"} on the Assigned list.`
              : `Signed in to Google Classroom${who}, but the To-do list was not recognised yet (${page.reason}).`,
          };
        }
        return { ok: false, message: "Sign-in was not finished within 5 minutes; the window was closed. Press Sign in with browser to try again." };
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof SchoolSyncError) return { ok: false, message: msg };
      return { ok: false, message: /closed|disconnected|target|session/i.test(msg) ? "The sign-in window was closed before sign-in finished." : `Could not open the sign-in window: ${msg.slice(0, 200)}` };
    } finally {
      this.signingIn = false;
    }
  }
}
