// The PowerSchool provider against a fake browser that serves the fixture
// pages. No Chrome, no network: what is checked is where the provider is
// willing to navigate, how it classifies what comes back (signed in, session
// expired, unknown layout), and that page HTML only ever reaches disk under
// the data dir when the owner turned debug capture on.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LAYOUT_ERROR, type PortalBrowser, type PortalTab, type PowerSchoolConfig, PowerSchoolProvider, assertPortalUrl, captureHtml, scoreDetailUrl } from "../powerschool";
import { zonedEpoch } from "../time";
import { SchoolSyncError } from "../types";

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
const ORIGIN = "https://oldsaybrookschools.powerschool.com";
const HOME = `${ORIGIN}/guardian/home.html`;
const SIGNIN = `${ORIGIN}/public/home.html`;
const IDP = "https://accounts.google.com/o/saml2/idp?idpid=abc";
const TZ = "America/New_York";
const T0 = zonedEpoch(2026, 12, 10, 10, 0, TZ);

const scratch: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "jarvis-school-test-"));
  scratch.push(d);
  return d;
};
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

/** `html` may be a function for pages whose content changes after load (script-rendered rows). */
type Page = { url?: string; html: string | (() => string) };

function harness(over: Partial<PowerSchoolConfig> = {}) {
  const cfg: PowerSchoolConfig = { origin: ORIGIN, connected: true, autoRenewSession: false, debugCapture: false, timezone: TZ, ...over };
  const clock = { now: T0 };
  const dataDir = tmp();
  const b = {
    /** What the portal answers for a navigation: the page, and where the browser ended up. */
    serve: (url: string): Page => {
      if (url === HOME) return { html: fixture("home-classic.html") };
      if (url.includes("/guardian/scores.html")) return { html: fixture(url.includes("frn=004348127") ? "scores-modern.html" : "scores-classic.html") };
      return { html: "<html><body>Not found</body></html>" };
    },
    unavailable: null as string | null,
    navigations: [] as string[],
    visibleNavigations: [] as string[],
    tabsOpen: 0,
    ssoClicks: 0,
    /** Called when the SSO button is pressed; returns whether the page had one. */
    onSso: (_tab: { goto(p: Page & { url: string }): void }): boolean => false,
    /** Called on every poll of the visible window (the owner "does" things here). */
    onVisiblePoll: (_tab: { goto(p: Page & { url: string }): void }, _polls: number): void => {},
  };
  const makeTab = (log: string[], visible: boolean): PortalTab => {
    let current: Page & { url: string } = { url: "about:blank", html: "" };
    let polls = 0;
    const goto = (p: Page & { url: string }) => void (current = p);
    return {
      navigate: async (url) => {
        log.push(url);
        const page = b.serve(url);
        current = { url: page.url ?? url, html: page.html };
      },
      url: async () => {
        if (visible) b.onVisiblePoll({ goto }, ++polls);
        return current.url;
      },
      html: async () => (typeof current.html === "function" ? current.html() : current.html),
      clickSso: async () => {
        b.ssoClicks++;
        return b.onSso({ goto });
      },
    };
  };
  const browser: PortalBrowser = {
    unavailable: () => b.unavailable,
    withTab: async (fn) => {
      b.tabsOpen++;
      try {
        return await fn(makeTab(b.navigations, false));
      } finally {
        b.tabsOpen--;
      }
    },
    withVisibleTab: async (fn) => {
      b.tabsOpen++;
      try {
        return await fn(makeTab(b.visibleNavigations, true));
      } finally {
        b.tabsOpen--;
      }
    },
  };
  const logs: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
  const provider = new PowerSchoolProvider({
    browser,
    config: () => cfg,
    now: () => clock.now,
    sleep: async (ms) => void (clock.now += ms),
    dataDir,
    log: (level, msg, extra) => void logs.push({ level, msg, extra }),
    politeDelayMs: 5,
    signinTimeoutMs: 60_000,
  });
  const captures = () => (existsSync(join(dataDir, "school-debug")) ? readdirSync(join(dataDir, "school-debug")).sort() : []);
  return { cfg, clock, dataDir, b, provider, logs, captures };
}

const syncError = async (p: Promise<unknown>): Promise<SchoolSyncError> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(SchoolSyncError);
    return e as SchoolSyncError;
  }
  throw new Error("expected the sync to fail");
};

describe("where the provider may navigate", () => {
  test("only https pages of the portal origin under /guardian/", () => {
    expect(assertPortalUrl(HOME, ORIGIN)).toBe(HOME);
    for (const bad of [
      "http://oldsaybrookschools.powerschool.com/guardian/home.html", // not https
      "https://evil.example/guardian/home.html",
      "https://oldsaybrookschools.powerschool.com.evil.example/guardian/home.html",
      "https://oldsaybrookschools.powerschool.com@evil.example/guardian/home.html",
      "https://oldsaybrookschools.powerschool.com:8443/guardian/home.html",
      `${ORIGIN}/admin/home.html`,
      `${ORIGIN}/public/home.html`,
      "javascript:alert(1)",
      "file:///etc/passwd",
      "not a url",
    ]) {
      expect(() => assertPortalUrl(bad, ORIGIN)).toThrow(SchoolSyncError);
    }
  });

  test("score links from the page are resolved against the portal and must stay on its score page", () => {
    expect(scoreDetailUrl("scores.html?frn=004348112&fg=Q2", ORIGIN)).toBe(`${ORIGIN}/guardian/scores.html?frn=004348112&fg=Q2`);
    expect(scoreDetailUrl("/guardian/scores.html?frn=1", ORIGIN)).toBe(`${ORIGIN}/guardian/scores.html?frn=1`);
    for (const bad of ["https://evil.example/guardian/scores.html?frn=1", "//evil.example/guardian/scores.html", "../admin/scores.html", "home.html?ac=logoff", "javascript:void(0)", "/guardian/../public/scores.html"]) {
      expect(() => scoreDetailUrl(bad, ORIGIN)).toThrow(SchoolSyncError);
    }
  });
});

describe("status", () => {
  test("needs a sign-in first, then ready; unavailable without Chrome", () => {
    const h = harness({ connected: false });
    const st = h.provider.status();
    expect(st).toMatchObject({ state: "needs_setup", detail: "Not signed in to PowerSchool yet.", account: ORIGIN });
    expect(st.missing[0]).toContain("Sign in to PowerSchool");
    expect(st.missing[0]).toContain("never sees your password");
    h.cfg.connected = true;
    expect(h.provider.status()).toMatchObject({ state: "ready", missing: [] });
    h.b.unavailable = "Google Chrome is not installed on this Mac, so PowerSchool cannot be read.";
    expect(h.provider.status()).toMatchObject({ state: "unavailable", missing: ["Install Google Chrome on this Mac."] });
  });

  test("sync refuses without opening the browser when not connected or unavailable", async () => {
    const h = harness({ connected: false });
    expect((await syncError(h.provider.sync())).code).toBe("not_connected");
    h.cfg.connected = true;
    h.b.unavailable = "Google Chrome is not installed on this Mac, so PowerSchool cannot be read.";
    expect((await syncError(h.provider.sync())).code).toBe("unavailable");
    expect(h.b.navigations).toEqual([]);
  });
});

describe("sync", () => {
  test("reads the grades page and the current term's score page of every class", async () => {
    const h = harness();
    const out = await h.provider.sync();
    // home, then one Q2 score page for each of the five classes that link one (Advisory has none).
    expect(h.b.navigations[0]).toBe(HOME);
    expect(h.b.navigations).toHaveLength(6);
    for (const url of h.b.navigations) expect(url.startsWith(`${ORIGIN}/guardian/`)).toBe(true);
    for (const url of h.b.navigations.slice(1)) {
      expect(url).toContain("/guardian/scores.html?frn=");
      expect(url).toContain("fg=Q2");
    }
    expect(h.b.tabsOpen).toBe(0); // the tab is released

    expect(out.courses.map((c) => c.name)).toEqual(["English 10 Honors", "Algebra II", "Chemistry & Lab", "AP U.S. History", "Physical Education 10", "Advisory 10"]);
    expect(out.courses[1]).toMatchObject({ id: "frn004348127", teacher: "Okafor, Samuel", currentTerm: "Q2", tardies: 2 });
    expect(out.grades.filter((g) => g.courseId === "frn004348112").map((g) => [g.term, g.letter, g.percent])).toEqual([
      ["Q1", "A-", 91],
      ["Q2", "B+", 88],
      ["S1", "A-", 90],
      ["Y1", "A-", 90],
    ]);
    const algebra = out.assignments.filter((a) => a.courseId === "frn004348127");
    expect(algebra.map((a) => [a.title, a.scoreText, a.missing])).toEqual([
      ["Unit 5 Test: Polynomials", null, false],
      ["Unit 5 Quiz", "7.5/10", false],
      ["5.3 Factoring Practice", "0/10", true],
      ["5.1 Polynomial Operations", "10/10", false],
    ]);
    expect(algebra[0]).toMatchObject({ term: "Q2", category: "Tests", link: null, dueDateOnly: true, dueAt: zonedEpoch(2026, 12, 10, 0, 0, TZ) });
    expect(out.complete).toContainEqual({ courseId: "frn004348127", term: "Q2" });
    expect(out.warnings).toEqual([]);
  });

  test("nothing is written to disk unless debug capture is on", async () => {
    const h = harness();
    await h.provider.sync();
    expect(h.captures()).toEqual([]);
    expect(readdirSync(h.dataDir)).toEqual([]);
  });

  test("debug capture saves the fetched pages under <data dir>/school-debug, owner-only", async () => {
    const h = harness({ debugCapture: true });
    await h.provider.sync();
    const files = h.captures();
    expect(files).toHaveLength(6);
    expect(files.filter((f) => f.endsWith("-home.html"))).toHaveLength(1);
    expect(files.filter((f) => f.includes("-scores-frn004348127-Q2"))).toHaveLength(1);
    const home = join(h.dataDir, "school-debug", files.find((f) => f.endsWith("-home.html"))!);
    expect(readFileSync(home, "utf8")).toBe(fixture("home-classic.html"));
    expect(statSync(home).mode & 0o777).toBe(0o600);
    expect(statSync(join(h.dataDir, "school-debug")).mode & 0o777).toBe(0o700);
    expect(h.logs.some((l) => l.msg === "saved portal HTML for debugging")).toBe(true);
  });

  test("captures are pruned to the newest 40 and never escape the data dir", () => {
    const dir = tmp();
    for (let i = 0; i < 45; i++) captureHtml(dir, `page-${i}`, "<html></html>", T0 + i * 1000);
    const files = readdirSync(join(dir, "school-debug")).sort();
    expect(files).toHaveLength(40);
    expect(files[0]).toContain("page-5");
    const odd = captureHtml(dir, "../../../etc/passwd", "x", T0 + 60_000);
    expect(odd).not.toBeNull();
    expect(odd!.startsWith(join(dir, "school-debug"))).toBe(true);
    expect(odd!.slice(join(dir, "school-debug").length + 1)).not.toContain("/");
  });

  test("an expired session (public sign-in page) is needs_signin, and nothing else is opened", async () => {
    const h = harness();
    h.b.serve = () => ({ url: SIGNIN, html: fixture("signin.html") });
    const e = await syncError(h.provider.sync());
    expect(e.code).toBe("needs_signin");
    expect(e.needsOwner).toBe(true);
    expect(e.message).toBe("PowerSchool session expired (the portal showed its public sign-in page). Open the School page and press Sign in to PowerSchool again.");
    expect(h.b.navigations).toEqual([HOME]);
    expect(h.b.ssoClicks).toBe(0); // renewal is opt-in
  });

  test("a sign-in form served in place, or a bounce to the identity provider, is also needs_signin", async () => {
    const h = harness();
    h.b.serve = () => ({ html: fixture("signin.html") }); // URL stays /guardian/home.html
    expect((await syncError(h.provider.sync())).message).toContain("the portal showed a sign-in form");
    h.b.serve = () => ({ url: IDP, html: "<html><body>Choose an account</body></html>" });
    const e = await syncError(h.provider.sync());
    expect(e.code).toBe("needs_signin");
    expect(e.message).toContain("sent away from the portal");
    expect(h.b.navigations).toEqual([HOME, HOME]); // the provider itself never opened anything else
  });

  test("a session that ends halfway through is needs_signin, not partial data", async () => {
    const h = harness();
    let scores = 0;
    const real = h.b.serve;
    h.b.serve = (url) => (url.includes("scores.html") && ++scores >= 3 ? { url: SIGNIN, html: fixture("signin.html") } : real(url));
    const e = await syncError(h.provider.sync());
    expect(e.code).toBe("needs_signin");
    expect(e.message).toContain("session ended during the sync");
  });

  test("an unknown layout says so: parsed 0 classes, portal layout not recognised", async () => {
    const h = harness();
    h.b.serve = () => ({ html: fixture("home-unknown-layout.html") });
    const e = await syncError(h.provider.sync());
    expect(e.code).toBe("layout");
    expect(e.message.startsWith(LAYOUT_ERROR)).toBe(true);
    expect(LAYOUT_ERROR).toBe("parsed 0 classes, portal layout not recognised");
    expect(e.message).toContain("save portal HTML for debugging");
    expect(h.captures()).toEqual([]);

    // With capture on, the page that could not be read is kept for tuning the parser.
    const d = harness({ debugCapture: true });
    d.b.serve = () => ({ html: fixture("home-unknown-layout.html") });
    const e2 = await syncError(d.provider.sync());
    expect(e2.message).toContain("The page was saved under school-debug/");
    expect(d.captures()).toHaveLength(1);
  });

  test("an unrecognised score page costs that class its detail, not the term grades", async () => {
    const h = harness();
    const real = h.b.serve;
    h.b.serve = (url) => (url.includes("frn=004348140") ? { html: "<html><body><a id=btnLogout>Sign Out</a><p>Something new</p></body></html>" } : real(url));
    const out = await h.provider.sync();
    expect(out.warnings).toHaveLength(1);
    expect(out.warnings[0]).toContain("Chemistry & Lab Q2: score detail not recognised");
    expect(out.grades.some((g) => g.courseId === "frn004348140")).toBe(true);
    expect(out.complete).not.toContainEqual({ courseId: "frn004348140", term: "Q2" });
    expect(out.complete).toContainEqual({ courseId: "frn004348112", term: "Q2" });
  });

  test("a score link that points off the portal is skipped with a warning and never opened", async () => {
    const h = harness();
    h.b.serve = (url) =>
      url === HOME
        ? { html: fixture("home-bare.html").replace("scores.html?frn=004911&begdate=11/05/2026", "https://evil.example/guardian/scores.html?frn=004911&begdate=11/05/2026") }
        : { html: fixture("scores-classic.html") };
    const out = await h.provider.sync();
    expect(h.b.navigations.every((u) => u.startsWith(`${ORIGIN}/guardian/`))).toBe(true);
    expect(h.b.navigations.some((u) => u.includes("evil.example"))).toBe(false);
    expect(out.warnings.some((w) => w.includes("Refusing to open https://evil.example"))).toBe(true);
    expect(out.courses).toHaveLength(2);
  });

  test("script-rendered score rows are waited for (template placeholders are never stored)", async () => {
    const h = harness();
    const template = '<table><tr><th>Due Date</th><th>Category</th><th>Assignment</th><th>Score</th></tr><tr><td>{{assignment.dueDate}}</td><td>{{assignment.category}}</td><td>{{assignment.name}}</td><td>{{assignment.score}}</td></tr></table><a id="btnLogout">Sign Out</a>';
    const reads = new Map<string, number>();
    const real = h.b.serve;
    h.b.serve = (url) => {
      if (!url.includes("frn=004348127")) return real(url);
      // First load shows the unrendered template; the fake "script" finishes two reads later.
      return {
        html: () => {
          const n = (reads.get(url) ?? 0) + 1;
          reads.set(url, n);
          return n < 3 ? template : fixture("scores-modern.html");
        },
      };
    };
    const out = await h.provider.sync();
    const algebra = out.assignments.filter((a) => a.courseId === "frn004348127");
    expect(algebra).toHaveLength(4);
    expect(out.assignments.some((a) => a.title.includes("{{"))).toBe(false);
  });
});

describe("automatic session renewal (opt-in)", () => {
  test("off by default: the SSO button is never pressed", async () => {
    const h = harness();
    h.b.serve = () => ({ url: SIGNIN, html: fixture("signin.html") });
    await syncError(h.provider.sync());
    expect(h.b.ssoClicks).toBe(0);
  });

  test("on: presses the portal's own button once and carries on when the portal comes back signed in", async () => {
    const h = harness({ autoRenewSession: true });
    let signedIn = false;
    const real = h.b.serve;
    h.b.serve = (url) => (signedIn ? real(url) : { url: SIGNIN, html: fixture("signin.html") });
    h.b.onSso = (tab) => {
      signedIn = true;
      tab.goto({ url: HOME, html: fixture("home-classic.html") }); // the browser followed the redirects itself
      return true;
    };
    const out = await h.provider.sync();
    expect(h.b.ssoClicks).toBe(1);
    expect(out.courses).toHaveLength(6);
    // The provider's own navigations were still portal pages only.
    expect(h.b.navigations.every((u) => u.startsWith(`${ORIGIN}/guardian/`))).toBe(true);
  });

  test("on, but the identity provider wants a person: gives up as needs_signin", async () => {
    const h = harness({ autoRenewSession: true });
    h.b.serve = () => ({ url: SIGNIN, html: fixture("signin.html") });
    h.b.onSso = (tab) => {
      tab.goto({ url: IDP, html: "<html><body>Enter your password</body></html>" });
      return true;
    };
    const e = await syncError(h.provider.sync());
    expect(e.code).toBe("needs_signin");
    expect(e.message).toContain("automatic renewal could not finish without you");
    expect(h.b.ssoClicks).toBe(1);
  });

  test("on, but the browser is not on the portal: nothing is pressed on a foreign page", async () => {
    const h = harness({ autoRenewSession: true });
    h.b.serve = () => ({ url: IDP, html: '<html><body><button id="saml-login">Sign in</button></body></html>' });
    const e = await syncError(h.provider.sync());
    expect(e.code).toBe("needs_signin");
    expect(h.b.ssoClicks).toBe(0);
  });
});

describe("sign-in in a visible window", () => {
  test("opens the portal, waits while the owner signs in elsewhere, verifies via the grades page", async () => {
    const h = harness({ connected: false });
    h.b.serve = () => ({ url: SIGNIN, html: fixture("signin.html") });
    h.b.onVisiblePoll = (tab, polls) => {
      if (polls === 2) tab.goto({ url: IDP, html: "<html>Google sign-in</html>" }); // the owner pressed the SSO button
      if (polls === 4) tab.goto({ url: HOME, html: fixture("home-classic.html") }); // and finished
    };
    const pending = h.provider.signIn();
    expect(h.provider.signinInProgress).toBe(true);
    const out = await pending;
    expect(out).toEqual({ ok: true, message: "Signed in to PowerSchool; 6 classes found." });
    expect(h.provider.signinInProgress).toBe(false);
    expect(h.b.visibleNavigations).toEqual([HOME]); // one navigation, to the portal; never to the provider
    expect(h.b.navigations).toEqual([]); // nothing headless
    expect(h.b.ssoClicks).toBe(0); // nothing is clicked or typed for the owner
    expect(h.b.tabsOpen).toBe(0);
  });

  test("a sign-in page that stays on /guardian/home.html is not mistaken for success", async () => {
    const h = harness({ connected: false });
    h.b.serve = () => ({ html: fixture("signin.html") });
    const out = await h.provider.signIn();
    expect(out.ok).toBe(false);
    expect(out.message).toContain("not finished within 5 minutes");
  });

  test("signed in but an unknown layout: still a success, and it says the table was not recognised", async () => {
    const h = harness({ connected: false });
    h.b.serve = () => ({ html: fixture("home-unknown-layout.html") });
    const out = await h.provider.signIn();
    expect(out.ok).toBe(true);
    expect(out.message).toContain("grades table was not recognised yet");
  });

  test("the window being closed, or Chrome missing, is reported plainly and never throws", async () => {
    const h = harness({ connected: false });
    h.b.serve = () => {
      throw new Error("Target closed");
    };
    expect(await h.provider.signIn()).toEqual({ ok: false, message: "The sign-in window was closed before sign-in finished." });
    expect(h.provider.signinInProgress).toBe(false);
    h.b.unavailable = "Google Chrome is not installed on this Mac, so PowerSchool cannot be read.";
    expect(await h.provider.signIn()).toEqual({ ok: false, message: "Google Chrome is not installed on this Mac, so PowerSchool cannot be read." });
  });

  test("a second sign-in and a sync are refused while the window is open", async () => {
    const h = harness();
    h.b.serve = () => ({ url: SIGNIN, html: fixture("signin.html") });
    let second: unknown;
    let syncDuring: Promise<SchoolSyncError> | null = null;
    h.b.onVisiblePoll = (tab, polls) => {
      if (polls === 1) {
        second = h.provider.signIn();
        syncDuring = syncError(h.provider.sync());
      }
      if (polls === 3) tab.goto({ url: HOME, html: fixture("home-classic.html") });
    };
    const first = await h.provider.signIn();
    expect(first.ok).toBe(true);
    expect(await second).toEqual({ ok: false, message: "A PowerSchool sign-in window is already open on the Mac." });
    const e = await syncDuring!;
    expect(e.code).toBe("transient");
    expect(e.needsOwner).toBe(false);
    expect(h.b.navigations).toEqual([]);
  });
});
