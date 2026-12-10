// The Classroom browser-mode provider against a fake browser serving the
// synthetic To-do fixtures. No Chrome, no network. What is checked: where it is
// willing to navigate, the polite pauses, that sign-in pages and challenges stop
// it with needs_signin (without their DOM being read), lazy lists, partial reads
// and debug capture.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLASSROOM_LAYOUT_ERROR, type ClassroomWebConfig, ClassroomWebProvider, MIN_POLITE_MS, TODO_PAGES, assertClassroomUrl } from "../classroom-web";
import { captureHtml, type PortalBrowser, type PortalTab } from "../powerschool";
import { zonedEpoch } from "../time";
import { SchoolSyncError } from "../types";

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
const TZ = "America/New_York";
const T0 = zonedEpoch(2026, 12, 10, 10, 0, TZ);
const ORIGIN = "https://classroom.google.com";
const URLS = TODO_PAGES.map((p) => `${ORIGIN}${p.path}`);
const [ASSIGNED, MISSING, DONE] = URLS as [string, string, string];
const SIGNIN = "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fclassroom.google.com%2Fu%2F0%2Fa%2Fnot-turned-in%2Fall";
const CHALLENGE = "https://accounts.google.com/v3/signin/challenge/pwd?TL=abc";

const scratch: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "jarvis-classroom-web-test-"));
  scratch.push(d);
  return d;
};
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

type Page = { url?: string; html: string | (() => string) };
const FIXTURES: Record<string, string> = { [ASSIGNED]: "classroom-assigned.html", [MISSING]: "classroom-missing.html", [DONE]: "classroom-done.html" };

function harness(over: Partial<ClassroomWebConfig> = {}, deps: { politeDelayMs?: number } = {}) {
  const cfg: ClassroomWebConfig = { connected: true, debugCapture: false, timezone: TZ, account: null, ...over };
  const clock = { now: T0 };
  const dataDir = tmp();
  /** Everything the provider did, in order: nav:<url> | sleep:<ms> | html:<url> | scroll | expand. */
  const events: string[] = [];
  const accounts: string[] = [];
  const b = {
    serve: (url: string): Page => (FIXTURES[url] ? { html: fixture(FIXTURES[url]!) } : { html: "<html><body>Not found</body></html>" }),
    unavailable: null as string | null,
    navigateError: null as Error | null,
    tabsOpen: 0,
    visibleOpen: 0,
    /** Give the headless tab scrollToEnd / expandSections (the real Chrome adapter has both). */
    scroll: null as null | ((goto: (p: Page & { url: string }) => void, current: () => Page & { url: string }) => void),
    expand: null as null | (() => number),
    /** Called on every url() poll of the visible window (the owner "does" things here). */
    onVisiblePoll: (_goto: (p: Page & { url: string }) => void, _polls: number): void => {},
  };
  const makeTab = (visible: boolean): PortalTab => {
    let current: Page & { url: string } = { url: "about:blank", html: "" };
    let polls = 0;
    const goto = (p: Page & { url: string }) => void (current = p);
    const tab: PortalTab = {
      navigate: async (url) => {
        events.push(`nav:${url}`);
        if (b.navigateError) throw b.navigateError;
        const page = b.serve(url);
        current = { url: page.url ?? url, html: page.html };
      },
      url: async () => {
        if (visible) b.onVisiblePoll(goto, ++polls);
        return current.url;
      },
      html: async () => {
        events.push(`html:${current.url}`);
        return typeof current.html === "function" ? current.html() : current.html;
      },
      clickSso: async () => {
        throw new Error("the Classroom provider must never press a sign-in button");
      },
    };
    if (!visible && b.scroll) {
      tab.scrollToEnd = async () => {
        events.push("scroll");
        b.scroll!(goto, () => current);
      };
    }
    if (!visible && b.expand) {
      tab.expandSections = async () => {
        events.push("expand");
        return b.expand!();
      };
    }
    return tab;
  };
  const browser: PortalBrowser = {
    unavailable: () => b.unavailable,
    withTab: async (fn) => {
      b.tabsOpen++;
      return fn(makeTab(false));
    },
    withVisibleTab: async (fn) => {
      b.visibleOpen++;
      return fn(makeTab(true));
    },
  };
  const provider = new ClassroomWebProvider({
    browser,
    config: () => cfg,
    now: () => clock.now,
    sleep: async (ms) => {
      events.push(`sleep:${ms}`);
      clock.now += ms;
    },
    dataDir,
    onAccount: (e) => void accounts.push(e),
    ...deps,
  });
  const navigations = () => events.filter((e) => e.startsWith("nav:")).map((e) => e.slice(4));
  const captures = () => (existsSync(join(dataDir, "school-debug")) ? readdirSync(join(dataDir, "school-debug")).sort() : []);
  return { cfg, clock, dataDir, events, accounts, b, provider, navigations, captures };
}

async function syncError(p: ClassroomWebProvider): Promise<SchoolSyncError> {
  try {
    await p.sync();
  } catch (e) {
    expect(e).toBeInstanceOf(SchoolSyncError);
    return e as SchoolSyncError;
  }
  throw new Error("sync did not fail");
}

/** Sleeps between consecutive navigations (the polite pause before each page load). */
function pausesBeforeNavigations(events: string[]): number[] {
  const out: number[] = [];
  let seen = false;
  let lastSleep = 0;
  for (const e of events) {
    if (e.startsWith("sleep:")) lastSleep = Number(e.slice(6));
    if (e.startsWith("nav:")) {
      if (seen) out.push(lastSleep);
      seen = true;
      lastSleep = 0;
    }
  }
  return out;
}

describe("addresses", () => {
  test("only https pages of classroom.google.com", () => {
    expect(assertClassroomUrl(ASSIGNED)).toBe(ASSIGNED);
    for (const bad of ["http://classroom.google.com/u/0/a/missing/all", "https://accounts.google.com/", "https://classroom.google.com.evil.example/", "https://user:pw@classroom.google.com/", "https://classroom.googleapis.com/v1/courses", "https://classroom.google.com/batchexecute".replace("classroom.google.com", "clients6.google.com"), "javascript:alert(1)", "nope"]) {
      expect(() => assertClassroomUrl(bad)).toThrow(SchoolSyncError);
    }
    // The To-do paths are constants on that origin.
    for (const u of URLS) expect(u.startsWith(`${ORIGIN}/u/0/a/`)).toBe(true);
  });
});

describe("status", () => {
  test("unavailable without Chrome, needs setup before the first sign-in, ready after", () => {
    const h = harness({ connected: false });
    h.b.unavailable = "Google Chrome is not installed on this Mac, so Google Classroom cannot be read.";
    expect(h.provider.status()).toMatchObject({ state: "unavailable", account: null });
    h.b.unavailable = null;
    const st = h.provider.status();
    expect(st).toMatchObject({ state: "needs_setup", detail: "Not signed in to Google Classroom in JARVIS's browser yet.", account: null });
    expect(st.missing[0]).toContain("Sign in with browser");
    expect(st.missing[0]).toContain("JARVIS never sees your password");
    h.cfg.connected = true;
    expect(h.provider.status()).toMatchObject({ state: "ready", account: "classroom.google.com" });
    h.cfg.account = "sam.student@school.example";
    expect(h.provider.status()).toMatchObject({ state: "ready", account: "sam.student@school.example" });
    expect(h.provider.status().detail).toContain("as sam.student@school.example");
  });

  test("a sync before sign-in fails cleanly without opening a tab", async () => {
    const h = harness({ connected: false });
    const e = await syncError(h.provider);
    expect(e.code).toBe("not_connected");
    expect(h.b.tabsOpen).toBe(0);
  });
});

describe("sync", () => {
  test("reads Assigned, Missing and Done in one tab, politely, and nothing else", async () => {
    const h = harness();
    const data = await h.provider.sync();
    expect(h.b.tabsOpen).toBe(1);
    expect(h.navigations()).toEqual([ASSIGNED, MISSING, DONE]);
    for (const pause of pausesBeforeNavigations(h.events)) expect(pause).toBeGreaterThanOrEqual(MIN_POLITE_MS);
    expect(data.courses.map((c) => c.name)).toEqual(["Algebra II", "English 10", "Chemistry"]);
    expect(data.assignments).toHaveLength(14);
    expect(data.complete).toEqual(data.courses.map((c) => ({ courseId: c.id })));
    expect(data.coursesPartial).toBeUndefined();
    expect(data.warnings).toEqual([]);
    expect(data.grades).toEqual([]);
    expect(h.accounts).toEqual(["sam.student@school.example"]);
    // Every DOM read happened on Classroom.
    expect(h.events.filter((e) => e.startsWith("html:")).every((e) => e.startsWith(`html:${ORIGIN}/`))).toBe(true);
    expect(h.captures()).toEqual([]); // debug capture is off
  });

  test("the polite pause never drops below 1.5 s, whatever is configured", async () => {
    const h = harness({}, { politeDelayMs: 10 });
    h.b.scroll = () => {};
    await h.provider.sync();
    const pauses = pausesBeforeNavigations(h.events);
    expect(pauses).toHaveLength(2);
    for (const p of pauses) expect(p).toBe(MIN_POLITE_MS);
    // Scroll rounds are paced the same way.
    const afterScroll = h.events.flatMap((e, i) => (e === "scroll" ? [h.events[i + 1]] : []));
    expect(afterScroll.length).toBeGreaterThan(0);
    for (const e of afterScroll) expect(e).toBe(`sleep:${MIN_POLITE_MS}`);
  });

  test("an expired session (sent to accounts.google.com) is needs_signin, and that page's DOM is never read", async () => {
    const h = harness();
    h.b.serve = (url) => ({ url: SIGNIN, html: "<html><body><input type=email></body></html>" + url });
    const e = await syncError(h.provider);
    expect(e.code).toBe("needs_signin");
    expect(e.needsOwner).toBe(true);
    expect(e.message).toContain("Google Classroom session expired");
    expect(e.message).toContain("accounts.google.com");
    expect(e.message).toContain("Sign in with browser");
    expect(h.events.some((ev) => ev.startsWith("html:"))).toBe(false);
    expect(h.navigations()).toEqual([ASSIGNED]); // stops at once; nothing on the sign-in page is touched
  });

  test("a \"verify it's you\" challenge is needs_signin with wording that JARVIS will not answer it", async () => {
    const h = harness();
    h.b.serve = () => ({ url: CHALLENGE, html: fixture("classroom-challenge.html") });
    const e = await syncError(h.provider);
    expect(e.code).toBe("needs_signin");
    expect(e.message).toContain("verify it's you");
    expect(e.message).toContain("JARVIS never answers these checks");
    expect(h.events.some((ev) => ev.startsWith("html:"))).toBe(false);
    // The same check shown on classroom.google.com itself.
    const h2 = harness();
    h2.b.serve = (url) => ({ url, html: fixture("classroom-challenge.html") });
    expect((await syncError(h2.provider)).code).toBe("needs_signin");
  });

  test("a session that ends half-way is needs_signin", async () => {
    const h = harness();
    const serve = h.b.serve;
    h.b.serve = (url) => (url === MISSING ? { url: SIGNIN, html: "" } : serve(url));
    const e = await syncError(h.provider);
    expect(e.code).toBe("needs_signin");
    expect(h.navigations()).toEqual([ASSIGNED, MISSING]);
  });

  test("an unknown layout is an actionable layout error; with debug capture the page lands in school-debug/classroom-*.html", async () => {
    const h = harness();
    h.b.serve = (url) => ({ url, html: fixture("classroom-unknown.html") });
    const e = await syncError(h.provider);
    expect(e.code).toBe("layout");
    expect(e.message).toContain(CLASSROOM_LAYOUT_ERROR);
    expect(e.message).toContain("Assigned: no assignment links");
    expect(e.message).toContain("save fetched pages for debugging");
    expect(h.captures()).toEqual([]);

    const h2 = harness({ debugCapture: true });
    h2.b.serve = (url) => ({ url, html: fixture("classroom-unknown.html") });
    const e2 = await syncError(h2.provider);
    expect(e2.message).toContain("school-debug/classroom-");
    const files = h2.captures();
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^classroom-\d{4}-\d{2}-\d{2}T[\d-]+Z-assigned\.html$/);
    expect(readFileSync(join(h2.dataDir, "school-debug", files[0]!), "utf8")).toContain("temporarily unavailable");
  });

  test("debug capture saves each list it read", async () => {
    const h = harness({ debugCapture: true });
    await h.provider.sync();
    expect(h.captures().map((f) => f.replace(/^classroom-[^Z]+Z-/, ""))).toEqual(["assigned.html", "missing.html", "done.html"]); // in reading order (timestamps)
  });

  test("old captures are pruned oldest-first across PowerSchool and Classroom files", () => {
    const dir = tmp();
    for (let i = 0; i < 30; i++) captureHtml(dir, `home-${i}`, "x", T0 + i * 2000);
    for (let i = 0; i < 30; i++) captureHtml(dir, `assigned-${i}`, "x", T0 + i * 2000 + 1000, "classroom-");
    const files = readdirSync(join(dir, "school-debug"));
    expect(files).toHaveLength(40);
    // The 20 oldest (10 of each kind) went; the newest of both kinds stayed.
    expect(files.filter((f) => f.startsWith("classroom-"))).toHaveLength(20);
    expect(files.some((f) => f.endsWith("-home-29.html"))).toBe(true);
    expect(files.some((f) => f.endsWith("-assigned-29.html"))).toBe(true);
    expect(files.some((f) => f.endsWith("-home-9.html") || f.endsWith("-assigned-9.html"))).toBe(false);
  });

  test("waits for the app to render the list", async () => {
    const h = harness();
    let reads = 0;
    const shell = `<html><body><div role="tablist"><a href="/u/0/a/not-turned-in/all">Assigned</a></div><div class="spinner"></div></body></html>`;
    const serve = h.b.serve;
    h.b.serve = (url) => (url === ASSIGNED ? { html: () => (++reads < 3 ? shell : fixture("classroom-assigned.html")) } : serve(url));
    const data = await h.provider.sync();
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(data.assignments.filter((a) => a.submissionState === "NEW" && !a.missing)).toHaveLength(7);
  });

  test("lazily loaded lists: opens collapsed sections and scrolls until the list stops growing", async () => {
    const h = harness();
    const full = fixture("classroom-done.html");
    // Only the first two Done rows render until the page is scrolled.
    const firstTwo = full.replace(/(<li class="MHxtic">(?:(?!<\/li>)[\s\S])*<\/li>\s*){2}((?:<li[\s\S]*?<\/li>\s*)+)<\/ol>/, (m, _last, rest: string) => m.replace(rest, ""));
    expect(firstTwo).not.toBe(full);
    let scrolled = false;
    const serve = h.b.serve;
    h.b.serve = (url) => (url === DONE ? { html: () => (scrolled ? full : firstTwo) } : serve(url));
    h.b.scroll = (_goto, current) => {
      if (current().url === DONE) scrolled = true;
    };
    let opened = 0;
    h.b.expand = () => (opened++ === 0 ? 1 : 0); // the first page had one collapsed section
    const data = await h.provider.sync();
    expect(data.assignments.filter((a) => a.submissionState !== "NEW")).toHaveLength(4);
    expect(data.warnings).toEqual([]);
    expect(h.events.filter((e) => e === "expand").length).toBeGreaterThanOrEqual(3);
  });

  test("a list that never stops growing is a partial read: warning, nothing marked removed", async () => {
    const h = harness();
    let n = 0;
    const row = (i: number) => `<li><a href="/u/0/c/NTI4MDY3NzY0MTU3/a/item${String(i).padStart(4, "0")}"><div>Item ${i}</div><div>Algebra II</div><div>Turned in</div></a></li>`;
    const serve = h.b.serve;
    h.b.serve = (url) => (url === DONE ? { html: () => `<ol>${Array.from({ length: ++n * 3 }, (_, i) => row(i)).join("")}</ol>` } : serve(url));
    h.b.scroll = () => {};
    const data = await h.provider.sync();
    expect(data.warnings.join(" ")).toContain("Done: the list was still growing");
    expect(data.complete).toEqual([]);
    expect(data.coursesPartial).toBe(true);
  });

  test("a list with no items and no 'nothing here' message is not trusted as empty", async () => {
    const h = harness();
    const serve = h.b.serve;
    const tabsOnly = `<html><body><div role="tablist"><a href="/u/0/a/not-turned-in/all">Assigned</a><a href="/u/0/a/missing/all">Missing</a></div></body></html>`;
    h.b.serve = (url) => (url === MISSING ? { html: tabsOnly } : serve(url));
    const data = await h.provider.sync();
    expect(data.warnings).toEqual(['Missing: no items and no "nothing here" message, so nothing was marked as removed this time.']);
    expect(data.complete).toEqual([]);
    expect(data.coursesPartial).toBe(true);
    // An explicit empty list is trusted.
    const h2 = harness();
    h2.b.serve = (url) => (url === MISSING ? { html: fixture("classroom-missing-empty.html") } : serve(url));
    const ok = await h2.provider.sync();
    expect(ok.warnings).toEqual([]);
    expect(ok.complete.length).toBe(3);
  });

  test("browser failures are transient (retried later), not the owner's problem", async () => {
    const h = harness();
    h.b.navigateError = new Error("Navigation failed: net::ERR_INTERNET_DISCONNECTED");
    const e = await syncError(h.provider);
    expect(e.code).toBe("transient");
    expect(e.needsOwner).toBe(false);
    expect(e.message).toContain("ERR_INTERNET_DISCONNECTED");
  });
});

describe("sign-in (visible window)", () => {
  test("waits while the owner is at Google / the school's SSO, succeeds when the To-do page loads", async () => {
    const h = harness({ connected: false });
    h.b.serve = (url) => ({ url: SIGNIN, html: `<html>${url}</html>` });
    h.b.onVisiblePoll = (goto, polls) => {
      if (polls === 2) goto({ url: "https://sso.school.example/adfs/ls/", html: "<form><input name=password></form>" });
      if (polls === 3) goto({ url: CHALLENGE, html: fixture("classroom-challenge.html") });
      if (polls === 4) goto({ url: ASSIGNED, html: fixture("classroom-assigned.html") });
    };
    const out = await h.provider.signIn();
    expect(out).toEqual({ ok: true, message: "Signed in to Google Classroom as sam.student@school.example; 7 assignments on the Assigned list." });
    expect(h.b.visibleOpen).toBe(1);
    expect(h.navigations()).toEqual([ASSIGNED]);
    // The sign-in, SSO and challenge pages were never read, typed into or clicked.
    expect(h.events.filter((e) => e.startsWith("html:"))).toEqual([`html:${ASSIGNED}`]);
    expect(h.accounts).toEqual(["sam.student@school.example"]);
    expect(h.provider.signinInProgress).toBe(false);
  });

  test("landing on Classroom's home page opens the To-do list once", async () => {
    const h = harness({ connected: false });
    let navs = 0;
    h.b.serve = (url) => (++navs === 1 ? { url: `${ORIGIN}/u/0/h`, html: "<html><body><a href='/u/0/c/NTI4MDY3NzY0MTU3'><div>Algebra II</div></a></body></html>" } : { url, html: fixture("classroom-assigned.html") });
    const out = await h.provider.signIn();
    expect(out.ok).toBe(true);
    expect(h.navigations()).toEqual([ASSIGNED, ASSIGNED]);
  });

  test("gives up after the timeout; refuses a second window; never throws", async () => {
    const h = harness({ connected: false });
    h.b.serve = () => ({ url: SIGNIN, html: "" });
    const out = await h.provider.signIn();
    expect(out.ok).toBe(false);
    expect(out.message).toContain("not finished within 5 minutes");

    const h2 = harness({ connected: false });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h2.b.serve = (url) => ({ url, html: fixture("classroom-assigned.html") });
    const realSleep = h2.provider["deps"].sleep;
    h2.provider["deps"].sleep = async (ms: number) => {
      await gate;
      return realSleep(ms);
    };
    const first = h2.provider.signIn();
    await Promise.resolve();
    expect(h2.provider.signinInProgress).toBe(true);
    expect(await h2.provider.signIn()).toEqual({ ok: false, message: "A Google Classroom sign-in window is already open on the Mac." });
    expect((await syncError(h2.provider)).code).toBe("not_connected");
    release();
    expect((await first).ok).toBe(true);

    const h3 = harness({ connected: false });
    h3.b.unavailable = "Google Chrome is not installed on this Mac, so Google Classroom cannot be read.";
    expect(await h3.provider.signIn()).toEqual({ ok: false, message: "Google Chrome is not installed on this Mac, so Google Classroom cannot be read." });
    const h4 = harness({ connected: false });
    h4.b.navigateError = new Error("Target closed");
    expect(await h4.provider.signIn()).toEqual({ ok: false, message: "The sign-in window was closed before sign-in finished." });
  });
});
