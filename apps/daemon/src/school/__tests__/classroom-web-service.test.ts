// Classroom in BROWSER mode through the whole School service: the real
// ClassroomWebProvider over a fake browser serving the synthetic To-do
// fixtures, the real store (in-memory), fake clock and outbox. Covers the mode
// choice, the "classroom" source being filled (to-do, overdue, quarter filter),
// the polite poller cadence with backoff, the session-expired trouble period,
// and one sign-in window at a time.
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetSchool, store } from "./_db";
import { MIN, READY, T0, TZ, harness, ny } from "./_harness";
import { ClassroomWebProvider, TODO_PAGES } from "../classroom-web";
import type { PortalBrowser } from "../powerschool";
import { SCHOOL_KEYS } from "../settings";
import { HOUR_MS } from "../time";

beforeEach(() => resetSchool());

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
const ORIGIN = "https://classroom.google.com";
const FIXTURES: Record<string, string> = Object.fromEntries(TODO_PAGES.map((p) => [`${ORIGIN}${p.path}`, `classroom-${p.list}.html`]));
const SIGNIN = "https://accounts.google.com/v3/signin/identifier?continue=x";

/** The harness with a real browser-mode provider whose browser serves the fixtures (or a sign-in page once `expired`). */
function browserHarness(opts: { mode?: "api" | "browser" | null } = {}) {
  const web = { expired: false, tabs: 0, visible: 0, navigations: [] as string[] };
  let clockRef: { now: number } = { now: T0 };
  let settingsRef = new Map<string, unknown>();
  const browser: PortalBrowser = {
    unavailable: () => null,
    withTab: async (fn) => {
      web.tabs++;
      let url = "about:blank";
      return fn({
        navigate: async (u) => {
          web.navigations.push(u);
          url = web.expired ? SIGNIN : u;
        },
        url: async () => url,
        html: async () => (FIXTURES[url] ? fixture(FIXTURES[url]!) : ""),
        clickSso: async () => false,
      });
    },
    withVisibleTab: async (fn) => {
      web.visible++;
      let url = "about:blank";
      return fn({
        navigate: async (u) => void (url = u),
        url: async () => url,
        html: async () => (FIXTURES[url] ? fixture(FIXTURES[url]!) : ""),
        clickSso: async () => false,
      });
    },
  };
  const provider = new ClassroomWebProvider({
    browser,
    config: () => ({
      connected: settingsRef.get(SCHOOL_KEYS.classroomBrowserConnected) === true,
      debugCapture: false,
      timezone: TZ,
      account: (settingsRef.get(SCHOOL_KEYS.classroomBrowserAccount) as string | undefined) ?? null,
    }),
    onAccount: (e) => void settingsRef.set(SCHOOL_KEYS.classroomBrowserAccount, e),
    now: () => clockRef.now,
    sleep: async () => {},
    dataDir: mkdtempSync(join(tmpdir(), "jarvis-classroom-web-svc-")),
  });
  const h = harness({ classroomWeb: provider });
  clockRef = h.clock;
  settingsRef = h.settings;
  if (opts.mode === null) h.settings.delete(SCHOOL_KEYS.classroomMode);
  else h.settings.set(SCHOOL_KEYS.classroomMode, opts.mode ?? "browser");
  return { ...h, web, provider };
}

describe("mode", () => {
  test("automatic: browser while the Classroom API is not connected, the API once it is", async () => {
    const h = browserHarness({ mode: null });
    let st = await h.service.status();
    expect(st.classroom).toMatchObject({ mode: "browser", state: "needs_setup", detail: "Not signed in to Google Classroom in JARVIS's browser yet.", signinInProgress: false });
    expect(st.classroom.missing[0]).toContain("Sign in with browser");
    h.classroom.state = READY;
    st = await h.service.status();
    expect(st.classroom.mode).toBe("api");
    expect(st.classroom.signinInProgress).toBeUndefined();
  });

  test("the owner's choice wins, and is a setting", async () => {
    const h = browserHarness({ mode: null });
    h.classroom.state = READY;
    const st = await h.service.updateSettings({ classroom: { mode: "browser" } });
    expect(h.settings.get(SCHOOL_KEYS.classroomMode)).toBe("browser");
    expect(st.classroom.mode).toBe("browser");
    expect((await h.service.updateSettings({ classroom: { mode: "api" } })).classroom.mode).toBe("api");
  });
});

describe("browser mode fills the classroom source", () => {
  test("sync reads the three lists into the store; to-do, overdue and done come out right", async () => {
    const h = browserHarness();
    h.settings.set(SCHOOL_KEYS.classroomBrowserConnected, true);
    const r = await h.service.sync("classroom");
    expect(r.ok).toBe(true);
    expect(r.classroom).toBe("synced 3 courses, 14 assignments");
    expect(r.powerschool).toBe("not requested");
    expect(h.web.navigations).toEqual(TODO_PAGES.map((p) => `${ORIGIN}${p.path}`));
    expect(h.classroom.calls).toBe(0); // the API provider was not used
    expect(store.getSyncState("classroom")).toMatchObject({ lastSuccessAt: T0, courses: 3, assignments: 14 });

    const st = await h.service.status();
    expect(st.classroom).toMatchObject({ state: "ready", mode: "browser", account: "sam.student@school.example", lastSuccessAt: T0, courses: 3, assignments: 14 });
    // Seven assigned (one due within 24 h), three missing (Chapter 3 review also shows as turned in late, so it is done).
    expect(st.counts).toEqual({ todo: 7, dueSoon: 1, dueToday: 1, overdue: 3, courses: 3 });

    const o = await h.service.overview();
    expect(o.todo.today.map((a) => a.title)).toEqual(["Unit 5 problem set"]);
    expect(o.todo.tomorrow.map((a) => a.title)).toEqual(["Essay draft"]);
    expect(o.todo.noDue.map((a) => a.title).sort()).toEqual(["Draft essay outline", "Safety contract"]);
    expect(o.overdue.total).toBe(3);
    expect(o.overdue.courses.flatMap((g) => g.items.map((a) => a.title))).toEqual(["Periodic table poster", "Worksheet 4.2", "Vocabulary quiz"]);
    expect(o.overdue.courses[0]!.items[0]).toMatchObject({ source: "classroom", missing: true, link: "https://classroom.google.com/c/NjM0NTAwMDEyMzQ1/a/NzAyMDAwMDAwMDAz/details" });
    const done = h.service.assignments({ status: "done" });
    expect(done.assignments.map((a) => a.title).sort()).toEqual(["Chapter 3 review", "Density lab", "Late work policy", "Poetry response"]);
  });

  test("the quarter filter applies: missing work from before the quarter drops out of overdue and reminders", async () => {
    const h = browserHarness();
    h.settings.set(SCHOOL_KEYS.classroomBrowserConnected, true);
    h.settings.set(SCHOOL_KEYS.termDates, { Q1: { begin: "2026-08-31", end: "2026-11-30" }, Q2: { begin: "2026-12-01", end: "2027-01-29" } });
    await h.service.sync("classroom");
    const st = await h.service.status();
    expect(st.term.current).toEqual({ label: "Q2", start: "2026-12-01", end: "2027-01-29" });
    expect(st.counts.overdue).toBe(2); // the Nov 30 poster belongs to Q1
    const o = await h.service.overview();
    expect(o.overdue.courses.flatMap((g) => g.items.map((a) => a.title))).toEqual(["Worksheet 4.2", "Vocabulary quiz"]);
    expect(h.service.reminderState().assignments.map((a) => a.title)).not.toContain("Periodic table poster");
    // The first-sync summary counts only this quarter's work.
    expect(h.outbox.map((m) => m.text.split("\n")[2])).toEqual(["Connected. 7 to do, 2 overdue across 3 courses."]);
  });

  test("Missing work is overdue even without a parsed due date", async () => {
    const h = browserHarness();
    h.settings.set(SCHOOL_KEYS.classroomBrowserConnected, true);
    await h.service.sync("classroom");
    const ws = h.service.assignments({ status: "all" }).assignments.find((a) => a.title === "Worksheet 4.2")!;
    expect(ws.status).toBe("overdue");
    store.applySync("classroom", { courses: [{ id: "528067764157", name: "Algebra II" }], assignments: [{ ...ws, dueAt: null, description: null, maxPoints: null, workType: null, assignedGrade: null, draftGrade: null, category: null, scoreText: null, percent: null, letter: null, term: null, updatedAt: null, late: false, missing: true, submissionState: "NEW" }], grades: [], complete: [], warnings: [], coursesPartial: true }, T0 + MIN);
    expect(h.service.assignments({ status: "overdue" }).assignments.map((a) => a.title)).toContain("Worksheet 4.2");
  });
});

describe("poller in browser mode", () => {
  test("at most every 2 hours, only 06:00–22:00, and backing off while it fails", async () => {
    const h = browserHarness();
    h.settings.set(SCHOOL_KEYS.classroomBrowserConnected, true);
    await h.service.tick();
    expect(h.web.tabs).toBe(1);
    h.clock.now = T0 + 30 * MIN; // the API mode would sync again here
    await h.service.tick();
    expect(h.web.tabs).toBe(1);
    expect((await h.service.status()).classroom.nextSyncAt).toBe(T0 + 2 * HOUR_MS);
    h.clock.now = T0 + 2 * HOUR_MS; // 12:00
    await h.service.tick();
    expect(h.web.tabs).toBe(2);

    // Failing reads (Chrome trouble) wait as long again as it has been failing: 2 h, 4 h, then 8 h.
    h.provider["deps"].browser.withTab = async () => {
      throw new Error("Chrome crashed");
    };
    const gap = async () => (await h.service.status()).classroom.nextSyncAt! - store.getSyncState("classroom").lastAttemptAt!;
    h.clock.now = T0 + 4 * HOUR_MS; // 14:00
    await h.service.tick();
    expect(store.getSyncState("classroom").lastError).toContain("Chrome crashed");
    expect(await gap()).toBe(2 * HOUR_MS);
    h.clock.now = T0 + 5 * HOUR_MS; // too early: nothing happens
    await h.service.tick();
    expect(store.getSyncState("classroom").lastAttemptAt).toBe(T0 + 4 * HOUR_MS);
    h.clock.now = T0 + 6 * HOUR_MS; // 16:00
    await h.service.tick();
    expect(await gap()).toBe(4 * HOUR_MS);
    h.clock.now = T0 + 10 * HOUR_MS; // 20:00: 8 h later would be 04:00, so the next read waits for 06:00
    await h.service.tick();
    expect((await h.service.status()).classroom.nextSyncAt).toBe(ny(2026, 12, 11, 6, 0));
    // Night: no reads between 22:00 and 06:00.
    h.clock.now = ny(2026, 12, 10, 23, 30);
    await h.service.tick();
    h.clock.now = ny(2026, 12, 11, 5, 59);
    await h.service.tick();
    expect(store.getSyncState("classroom").lastAttemptAt).toBe(T0 + 10 * HOUR_MS);
    expect(h.outbox.filter((m) => m.text.includes("needs you"))).toEqual([]); // transient: never messaged
  });

  test("an expired session: needs_signin once, one Telegram notice, then no more reads until the owner signs in", async () => {
    const h = browserHarness();
    h.settings.set(SCHOOL_KEYS.classroomBrowserConnected, true);
    await h.service.tick();
    expect(h.web.tabs).toBe(1);
    h.web.expired = true;
    h.clock.now = T0 + 2 * HOUR_MS;
    await h.service.tick();
    const st = await h.service.status();
    expect(st.classroom.state).toBe("needs_signin");
    expect(st.classroom.detail).toContain("Google Classroom session expired");
    expect(st.classroom.detail).toContain("Sign in with browser");
    expect(st.classroom.nextSyncAt).toBeNull();
    const notices = h.outbox.filter((m) => m.text.includes("needs you"));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.text).toContain("Google Classroom needs you");
    // Later passes neither read Classroom again nor repeat the notice.
    for (const hours of [4, 6, 8]) {
      h.clock.now = T0 + hours * HOUR_MS;
      await h.service.tick();
    }
    expect(h.web.tabs).toBe(2);
    expect(h.outbox.filter((m) => m.text.includes("needs you"))).toHaveLength(1);
    // The owner signs in again: browser mode, connected, synced, trouble over.
    h.web.expired = false;
    const r = await h.service.classroomBrowserSignin();
    expect(r.started).toBe(true);
    await h.service.signinSettled();
    expect(h.web.visible).toBe(1);
    expect((await h.service.status()).classroom.state).toBe("ready");
    expect(store.getSyncState("classroom").troubleSince).toBeNull();
  });
});

describe("sign-in and disconnect", () => {
  test("sign-in chooses browser mode, marks it connected and syncs", async () => {
    const h = browserHarness({ mode: null });
    h.classroom.state = READY; // even with the API connected, signing in with the browser is a choice
    const r = await h.service.classroomBrowserSignin();
    expect(r).toMatchObject({ started: true });
    expect(r.message).toContain("classroom.google.com");
    expect(h.events).toContain("classroom_signin_started");
    await h.service.signinSettled();
    expect(h.settings.get(SCHOOL_KEYS.classroomMode)).toBe("browser");
    expect(h.settings.get(SCHOOL_KEYS.classroomBrowserConnected)).toBe(true);
    expect(h.settings.get(SCHOOL_KEYS.classroomBrowserAccount)).toBe("sam.student@school.example");
    expect(store.getSyncState("classroom").assignments).toBe(14);
    expect(h.classroom.calls).toBe(0);
    expect(h.events).toContain("classroom_signin_finished");
  });

  test("one visible window at a time across PowerSchool and Classroom, and never during a browser read", async () => {
    const h = harness();
    h.settings.set(SCHOOL_KEYS.classroomMode, "browser");
    h.classroomWeb.state = READY;
    h.powerschool.state = READY;

    h.powerschool.signinInProgress = true;
    let r = await h.service.classroomBrowserSignin();
    expect(r).toMatchObject({ started: false });
    expect(r.message).toContain("Another sign-in window is already open");
    // …and a Classroom read waits instead of opening a tab in that window.
    expect((await h.service.sync("classroom")).classroom).toBe("skipped: a sign-in window is open on the Mac; this syncs after it closes");
    expect(h.classroomWeb.calls).toBe(0);
    h.powerschool.signinInProgress = false;

    h.classroomWeb.signinInProgress = true;
    expect((await h.service.powerschoolSignin()).message).toContain("Another sign-in window is already open");
    expect((await h.service.classroomBrowserSignin()).message).toBe("A Google Classroom sign-in window is already open on the Mac. Finish signing in there.");
    expect((await h.service.sync("powerschool")).powerschool).toBe("skipped: a sign-in window is open on the Mac; this syncs after it closes");
    h.classroomWeb.signinInProgress = false;

    let release!: () => void;
    h.powerschool.gate = new Promise<void>((res) => (release = res));
    const running = h.service.sync("powerschool");
    await h.flush();
    r = await h.service.classroomBrowserSignin();
    expect(r.message).toBe("A PowerSchool sync is reading through JARVIS's browser. Try again in a minute.");
    expect(h.classroomWeb.signins).toBe(0);
    release();
    await running;
  });

  test("disconnecting the browser sign-in forgets browser-mode data, but never the API's", async () => {
    const h = browserHarness();
    h.settings.set(SCHOOL_KEYS.classroomBrowserConnected, true);
    await h.service.sync("classroom");
    let st = await h.service.disconnectClassroomBrowser();
    expect(h.settings.get(SCHOOL_KEYS.classroomBrowserConnected)).toBe(false);
    expect(h.settings.get(SCHOOL_KEYS.classroomBrowserAccount)).toBeNull();
    expect(store.listAssignments("classroom", T0)).toEqual([]);
    expect(st.classroom.state).toBe("needs_setup");

    // In API mode the rows are the API's: the browser disconnect leaves them alone, and vice versa.
    const a = browserHarness({ mode: "api" });
    a.classroom.state = READY;
    store.applySync("classroom", { courses: [{ id: "c1", name: "Algebra II" }], assignments: [], grades: [], complete: [], warnings: [] }, T0);
    st = await a.service.disconnectClassroomBrowser();
    expect(store.listCourses("classroom")).toHaveLength(1);
    a.settings.set(SCHOOL_KEYS.classroomMode, "browser");
    await a.service.disconnectClassroom();
    expect(store.listCourses("classroom")).toHaveLength(1);
  });

  test("connecting the Classroom API chooses the API mode", async () => {
    const h = browserHarness({ mode: "browser" });
    await h.service.completeClassroomConnect("code-1");
    expect(h.settings.get(SCHOOL_KEYS.classroomMode)).toBe("api");
    await h.flush();
  });
});
