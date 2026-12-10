// PowerSchool provider. The portal has no student API, so this drives the
// daemon's dedicated Chrome profile: the owner signs in ONCE in a visible
// window (single sign-on — JARVIS never sees, asks for or stores a password),
// the session cookie stays in that profile, and syncs read two kinds of page
// headlessly in a tab of their own: /guardian/home.html and one
// /guardian/scores.html per class for the current term.
//
// Safety rules enforced here:
//   • the code only ever navigates to the configured portal origin
//     (assertPortalUrl). During the owner's manual sign-in the browser itself
//     follows the identity provider's redirects; this module never types into
//     or scripts those pages.
//   • read-only: page loads and DOM reads, no form posts.
//   • fetched HTML is written to disk only when the owner turns on debug
//     capture, and then only under the JARVIS data dir.
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { dayKey } from "../pulse/quiet";
import { classifyPortalPage, normalizePowerSchool, parseGradesHome, parsePortalDate, parseScoresPage, pickCurrentTerm, type PsDetail, type PsScoresPage } from "./powerschool-parse";
import { zonedEpoch } from "./time";
import type { ProviderStatus, SchoolProvider, SchoolSyncData } from "./types";
import { SchoolSyncError } from "./types";

export const HOME_PATH = "/guardian/home.html";
const SIGNIN_HINT = "Open the School page and press Sign in to PowerSchool";
export const LAYOUT_ERROR = "parsed 0 classes, portal layout not recognised";

/** A page the provider can drive. Deliberately tiny so tests can fake it. */
export interface PortalTab {
  navigate(url: string): Promise<void>;
  url(): Promise<string>;
  html(): Promise<string>;
  /** Press the portal's own single-sign-on button, if the page has one. Resolves to whether it did. */
  clickSso(): Promise<boolean>;
  /** Scroll the page and its scrollable panes to the end so lazily loaded rows render (read-only; Classroom browser mode). */
  scrollToEnd?(): Promise<void>;
  /** Open collapsed list sections: disclosure controls only ("No due date", "View all"), never an action. Resolves to how many it opened. */
  expandSections?(): Promise<number>;
}

export interface PortalBrowser {
  /** Why the browser cannot be used (Chrome missing), or null. */
  unavailable(): string | null;
  /** Headless, in a tab of its own (the agent's browser page is left alone). */
  withTab<T>(fn: (tab: PortalTab) => Promise<T>): Promise<T>;
  /** A visible window on the dedicated profile, for the owner. */
  withVisibleTab<T>(fn: (tab: PortalTab) => Promise<T>): Promise<T>;
}

export interface PowerSchoolConfig {
  /** Portal origin, e.g. https://oldsaybrookschools.powerschool.com */
  origin: string;
  /** A sign-in was verified at some point (not a credential). */
  connected: boolean;
  autoRenewSession: boolean;
  debugCapture: boolean;
  timezone: string;
  /** "auto" or a chosen quarter ("Q2"): which term's score pages to read. */
  quarter?: string;
}

export interface PowerSchoolDeps {
  browser: PortalBrowser;
  config: () => PowerSchoolConfig;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** JARVIS data dir; debug captures go to <dataDir>/school-debug. */
  dataDir: string;
  log?: (level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
  /** Quarter dates seen on the grades page, e.g. { Q2: { begin, end } } (ISO days). */
  onTermDates?: (dates: Record<string, { begin: string; end: string }>) => void;
  /** Pause between page loads (be polite to the portal). */
  politeDelayMs?: number;
  /** How long the owner has to finish signing in. */
  signinTimeoutMs?: number;
}

/** Refuse anything that is not an https page of the portal itself. */
export function assertPortalUrl(url: string, origin: string, pathPrefix = "/guardian/"): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new SchoolSyncError(`Refusing to open "${url.slice(0, 80)}": not a valid address.`, "layout");
  }
  if (u.protocol !== "https:" || u.origin !== origin || !u.pathname.startsWith(pathPrefix)) {
    throw new SchoolSyncError(`Refusing to open ${u.origin}${u.pathname}: only ${origin}${pathPrefix}… is allowed.`, "layout");
  }
  return u.toString();
}

/** Resolve a link found in a portal page and make sure it still points at the portal's score-detail page. */
export function scoreDetailUrl(href: string, origin: string): string {
  let abs: string;
  try {
    abs = new URL(href, `${origin}${HOME_PATH}`).toString();
  } catch {
    throw new SchoolSyncError(`Unusable score link "${href.slice(0, 80)}".`, "layout");
  }
  return assertPortalUrl(abs, origin, "/guardian/scores");
}

const DEBUG_DIR = "school-debug";
const DEBUG_KEEP = 40;

/** Save one fetched page for parser tuning. Only ever inside `dataDir`; old captures are pruned. `prefix` ("classroom-") goes before the timestamp. */
export function captureHtml(dataDir: string, name: string, html: string, now: number, prefix = ""): string | null {
  const base = resolve(dataDir);
  const dir = resolve(base, DEBUG_DIR);
  if (!dir.startsWith(base + sep)) return null;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
    const file = join(dir, `${prefix.replace(/[^a-z0-9-]+/gi, "")}${stamp}-${name.replace(/[^a-z0-9_-]+/gi, "_").slice(0, 60)}.html`);
    writeFileSync(file, html, { mode: 0o600 });
    // Oldest first by timestamp, whatever the prefix.
    const byStamp = (f: string) => f.replace(/^[a-z-]+(?=\d{4}-)/i, "");
    const files = readdirSync(dir).filter((f) => f.endsWith(".html")).sort((a, b) => byStamp(a).localeCompare(byStamp(b)));
    for (const f of files.slice(0, Math.max(0, files.length - DEBUG_KEEP))) rmSync(join(dir, f), { force: true });
    return file;
  } catch {
    return null;
  }
}

export type SigninOutcome = { ok: true; message: string } | { ok: false; message: string };

export class PowerSchoolProvider implements SchoolProvider {
  readonly id = "powerschool" as const;
  readonly label = "PowerSchool";
  private signingIn = false;

  constructor(private readonly deps: PowerSchoolDeps) {}

  get signinInProgress(): boolean {
    return this.signingIn;
  }

  status(): ProviderStatus {
    const cfg = this.deps.config();
    const why = this.deps.browser.unavailable();
    if (why) return { state: "unavailable", detail: why, missing: ["Install Google Chrome on this Mac."], account: cfg.origin };
    if (!cfg.connected) {
      return {
        state: "needs_setup",
        detail: "Not signed in to PowerSchool yet.",
        missing: [`${SIGNIN_HINT}; a Chrome window opens on this Mac. Sign in there with your school account (JARVIS never sees your password).`],
        account: cfg.origin,
      };
    }
    return { state: "ready", detail: "Signed in (session kept in JARVIS's own Chrome profile).", missing: [], account: cfg.origin };
  }

  private log(level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) {
    this.deps.log?.(level, msg, extra);
  }

  private capture(name: string, html: string) {
    if (!this.deps.config().debugCapture) return;
    const file = captureHtml(this.deps.dataDir, name, html, this.deps.now());
    if (file) this.log("info", "saved portal HTML for debugging", { file });
  }

  /** Load the grades page; classify what came back. */
  private async openHome(tab: PortalTab, origin: string): Promise<{ url: string; html: string; signedIn: boolean; reason: string }> {
    await tab.navigate(assertPortalUrl(`${origin}${HOME_PATH}`, origin));
    await this.deps.sleep(600);
    const url = await tab.url();
    const html = await tab.html();
    const page = classifyPortalPage(url, html, origin);
    return { url, html, signedIn: page.kind !== "signin", reason: page.reason };
  }

  /**
   * Opt-in session renewal (school.powerschool.autoRenewSession): press the
   * portal's own SSO button and let the browser follow the identity provider's
   * redirects with the sign-in saved in this profile. Nothing is typed; if the
   * provider wants anything from a person this gives up and the owner signs in
   * by hand.
   */
  private async tryRenew(tab: PortalTab, origin: string): Promise<{ url: string; html: string } | null> {
    // Only ever press a button on the portal's own page, never on wherever the browser was sent.
    const here = await tab.url().catch(() => "");
    if (!here.startsWith(`${origin}/`)) return null;
    if (!(await tab.clickSso().catch(() => false))) return null;
    for (let i = 0; i < 20; i++) {
      await this.deps.sleep(1000);
      const url = await tab.url().catch(() => "");
      if (!url.startsWith(`${origin}/guardian/`)) continue;
      const html = await tab.html();
      if (classifyPortalPage(url, html, origin).kind !== "signin") return { url, html };
    }
    return null;
  }

  /** Score pages may fill in after load (the modern portal renders rows with a script): wait briefly for rows. */
  private async readScores(tab: PortalTab): Promise<{ html: string; page: PsScoresPage }> {
    let html = "";
    let page: PsScoresPage = parseScoresPage("");
    let emptyPolls = 0;
    for (let i = 0; i < 8; i++) {
      await this.deps.sleep(i === 0 ? 500 : 700);
      html = await tab.html();
      page = parseScoresPage(html);
      // Unrendered template rows ("{{assignment.name}}") mean the script has not run yet.
      const pending = page.assignments.some((a) => a.name.includes("{{"));
      if (page.recognised && !pending && page.assignments.length) break;
      if (page.recognised && !pending && ++emptyPolls >= 3) break; // a class without assignments
    }
    page.assignments = page.assignments.filter((a) => !a.name.includes("{{"));
    return { html, page };
  }

  async sync(): Promise<SchoolSyncData> {
    const st = this.status();
    if (st.state !== "ready") throw new SchoolSyncError(st.detail, st.state === "unavailable" ? "unavailable" : "not_connected");
    if (this.signingIn) throw new SchoolSyncError("A PowerSchool sign-in window is open; sync will run when it closes.", "transient", false);
    const cfg = this.deps.config();
    const origin = cfg.origin;
    const today = dayKey(this.deps.now(), cfg.timezone);
    const polite = this.deps.politeDelayMs ?? 1200;

    return this.deps.browser.withTab(async (tab) => {
      let home = await this.openHome(tab, origin);
      if (!home.signedIn && cfg.autoRenewSession) {
        const renewed = await this.tryRenew(tab, origin);
        if (renewed) home = { ...renewed, signedIn: true, reason: "" };
      }
      if (!home.signedIn) {
        throw new SchoolSyncError(
          `PowerSchool session expired (${home.reason}). ${SIGNIN_HINT} again${cfg.autoRenewSession ? "; automatic renewal could not finish without you" : ""}.`,
          "needs_signin",
        );
      }
      this.capture("home", home.html);
      const parsed = parseGradesHome(home.html);
      if (!parsed.recognised || !parsed.classes.length) {
        throw new SchoolSyncError(
          `${LAYOUT_ERROR} (${parsed.reason || "no class rows"}). ${cfg.debugCapture ? `The page was saved under ${DEBUG_DIR}/ in the JARVIS data folder.` : "Turn on \"save portal HTML for debugging\" on the School page and sync again"} so the parser can be adjusted to this portal (docs/SCHOOL.md).`,
          "layout",
        );
      }

      const termDates: Record<string, { begin: string; end: string }> = {};
      for (const cls of parsed.classes)
        for (const t of cls.terms) {
          const b = parsePortalDate(t.begDate), e = parsePortalDate(t.endDate);
          if (/^Q[1-4]$/.test(t.term) && b && e && !termDates[t.term]) termDates[t.term] = { begin: b, end: e };
        }
      if (Object.keys(termDates).length) {
        try { this.deps.onTermDates?.(termDates); } catch { /* best effort */ }
      }

      const details: PsDetail[] = [];
      const warnings: string[] = [];
      let wanted = 0;
      for (const cls of parsed.classes) {
        const chosen = cfg.quarter && cfg.quarter !== "auto" ? cls.terms.find((t) => t.term === cfg.quarter && t.href) : undefined;
        const term = chosen ?? pickCurrentTerm(cls, today);
        if (!term?.href) continue;
        wanted++;
        let url: string;
        try {
          url = scoreDetailUrl(term.href, origin);
        } catch (e) {
          warnings.push(`${cls.name}: ${(e as Error).message}`);
          continue;
        }
        await this.deps.sleep(polite);
        await tab.navigate(url);
        const { html, page } = await this.readScores(tab);
        const where = classifyPortalPage(await tab.url(), html, origin);
        if (where.kind === "signin") throw new SchoolSyncError(`PowerSchool session ended during the sync (${where.reason}). ${SIGNIN_HINT} again.`, "needs_signin");
        this.capture(`scores-${cls.key}-${term.term}`, html);
        if (!page.recognised) {
          warnings.push(`${cls.name} ${term.term}: score detail not recognised (${page.reason}).`);
          continue;
        }
        details.push({ classKey: cls.key, term: term.term, page });
      }
      if (wanted && !details.length) warnings.unshift(`Term grades were read, but the score-detail layout was not recognised for any of ${wanted} classes.`);

      const [y, m, d] = [0, 1, 2].map((i) => (iso: string) => Number(iso.split("-")[i]));
      const dayStart = (iso: string) => zonedEpoch(y!(iso), m!(iso), d!(iso), 0, 0, cfg.timezone);
      const out = normalizePowerSchool(parsed, details, today, dayStart);
      this.log("info", "powerschool sync read", { classes: out.courses.length, scoreRows: out.assignments.length, detailPages: details.length, warnings: warnings.length });
      return { ...out, warnings };
    });
  }

  /**
   * Open the portal in a VISIBLE window and wait for the owner to finish
   * signing in; verified by the grades page loading. Resolves when the window
   * has closed again. Never throws.
   */
  async signIn(): Promise<SigninOutcome> {
    const why = this.deps.browser.unavailable();
    if (why) return { ok: false, message: why };
    if (this.signingIn) return { ok: false, message: "A PowerSchool sign-in window is already open on the Mac." };
    const origin = this.deps.config().origin;
    const deadline = this.deps.now() + (this.deps.signinTimeoutMs ?? 5 * 60_000);
    this.signingIn = true;
    try {
      return await this.deps.browser.withVisibleTab(async (tab): Promise<SigninOutcome> => {
        // A signed-out portal sends this to its own sign-in page; the owner takes it from there.
        await tab.navigate(assertPortalUrl(`${origin}${HOME_PATH}`, origin));
        while (this.deps.now() < deadline) {
          await this.deps.sleep(1500);
          const url = await tab.url();
          if (!url.startsWith(`${origin}/guardian/`)) continue; // still on the sign-in page or at the identity provider
          const html = await tab.html();
          if (classifyPortalPage(url, html, origin).kind === "signin") continue;
          const parsed = parseGradesHome(html);
          this.capture("signin-home", html);
          return {
            ok: true,
            message: parsed.classes.length
              ? `Signed in to PowerSchool; ${parsed.classes.length} classes found.`
              : `Signed in to PowerSchool, but the grades table was not recognised yet (${parsed.reason || "no class rows"}).`,
          };
        }
        return { ok: false, message: "Sign-in was not finished within 5 minutes; the window was closed. Press Sign in to PowerSchool to try again." };
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, message: /closed|disconnected|target|session/i.test(msg) ? "The sign-in window was closed before sign-in finished." : `Could not open the sign-in window: ${msg.slice(0, 200)}` };
    } finally {
      this.signingIn = false;
    }
  }
}

// ---------------------------------------------------------------------------
// the real browser (the daemon's shared headless Chrome connector)
// ---------------------------------------------------------------------------

/** JS run in the portal's sign-in page by the opt-in renewal: press its SSO button. */
const CLICK_SSO = `(() => {
  const el = document.querySelector('#saml-login, .saml-login, button[id*="saml" i], a[id*="saml" i], a[href*="/saml/" i], button[class*="saml" i], a[class*="saml" i]');
  if (!el) return false;
  el.click();
  return true;
})()`;

/**
 * JS for Classroom browser mode: scroll the window and every scrollable pane to its end so a
 * lazily loaded list renders its next rows. Reads nothing, changes nothing.
 */
const SCROLL_TO_END = `(() => {
  const els = [document.scrollingElement || document.documentElement];
  for (const el of document.querySelectorAll('main, [role="main"], div, ol, ul')) {
    if (el.scrollHeight > el.clientHeight + 40) {
      const oy = getComputedStyle(el).overflowY;
      if (oy === 'auto' || oy === 'scroll') els.push(el);
    }
  }
  for (const el of els) el.scrollTop = el.scrollHeight;
  window.scrollTo(0, document.body ? document.body.scrollHeight : 0);
})()`;

/**
 * JS for Classroom browser mode: open collapsed To-do sections. Only pure disclosure controls
 * are pressed: a collapsed (aria-expanded="false") section header named like a To-do section,
 * or a button reading "View all" / "Show more". Never a link, never anything inside an
 * assignment, a form, a dialog or a menu, never anything whose label names an action
 * (turn in, submit, comment, …). At most 12 per call.
 */
const EXPAND_SECTIONS = `(() => {
  const SECTION = /^(no due date|this week|next week|later|earlier|last week|today|tomorrow|upcoming|past due|overdue)$/i;
  const MORE = /^(view|see|show|load) (all|more)\\b/i;
  const DENY = /turn(ed)? ?in|hand ?in|submit|unsubmit|mark(ed)? as|comment|reply|post|send|add|create|join|leave|delete|remove|archive|unenrol|share|copy|edit|grade|return|attach|upload|sign ?out|log ?out|report|mute/i;
  let n = 0;
  for (const el of document.querySelectorAll('[aria-expanded="false"], button, [role="button"]')) {
    if (n >= 12) break;
    if (el.tagName === 'A' || el.closest('a[href], form, [role="dialog"], [role="menu"], [role="menubar"], [role="banner"], [role="navigation"], nav')) continue;
    const t = (el.innerText || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
    if (!t || t.length > 40 || DENY.test(t)) continue;
    const disclosure = el.getAttribute('aria-expanded') === 'false' && SECTION.test(t.replace(/\\s*\\d+( items?)?$/i, ''));
    const more = MORE.test(t) && (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button');
    if (!disclosure && !more) continue;
    el.click();
    n++;
  }
  return n;
})()`;

type BrowserCtx = { dataDir: string; log: (level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void; getSetting: <T>(key: string, fallback: T) => T };

/** PortalBrowser over @jarvis/connectors' HeadlessChrome (loaded lazily: importing this file never starts Chrome). `what` names the source in the "Chrome missing" text. */
export function chromePortalBrowser(ctx: BrowserCtx, what = "PowerSchool"): PortalBrowser {
  let chromeMissing: boolean | null = null;
  const load = () => import("@jarvis/connectors");
  // findChrome is a few existsSync calls; resolve it once in the background for the sync status() path.
  void load()
    .then((m) => {
      chromeMissing = m.findChrome() === null;
    })
    .catch(() => {
      chromeMissing = null;
    });
  return {
    unavailable: () => (chromeMissing ? `Google Chrome is not installed on this Mac, so ${what} cannot be read.` : null),
    async withTab(fn) {
      const { getBrowser } = await load();
      return getBrowser(ctx).withTab((tab) =>
        fn({
          navigate: async (url) => void (await tab.navigate(url)),
          url: async () => (await tab.info()).url,
          html: () => tab.html(),
          clickSso: async () => (await tab.evaluate<boolean>(CLICK_SSO)) === true,
          scrollToEnd: async () => void (await tab.evaluate(SCROLL_TO_END)),
          expandSections: async () => Number(await tab.evaluate<number>(EXPAND_SECTIONS)) || 0,
        }),
      );
    },
    async withVisibleTab(fn) {
      const { withVisibleBrowser } = await load();
      return withVisibleBrowser(ctx, (b) =>
        fn({
          navigate: async (url) => void (await b.navigate(url)),
          url: async () => (await b.info()).url,
          html: async () => String((await b.evaluate<string>("document.documentElement ? document.documentElement.outerHTML : ''")) ?? ""),
          clickSso: async () => false, // the owner drives the visible window
        }),
      );
    },
  };
}
