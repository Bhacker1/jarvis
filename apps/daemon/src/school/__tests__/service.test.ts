// The School service end to end on fakes: fake providers, a fake clock, an
// injected sender (nothing ever reaches a real channel) and the real store on
// an in-memory database. Covers the sync loop (throttles, overlap guard,
// clean skips), delivery (first-sync summary, retries, master switch, quiet
// hours) and the connection flows.
import { beforeEach, describe, expect, test } from "bun:test";
import { resetSchool, store } from "./_db";
import { type FakePortal, MIN, NOT_CONNECTED, READY, T0, TZ, backlog, classroomData, harness, ny, work } from "./_harness";
import { DELIVERY_RETRY_MS, SCHOOL_OAUTH_START } from "../service";
import { SCHOOL_KEYS } from "../settings";
import { DAY_MS, HOUR_MS } from "../time";
import { SchoolSyncError } from "../types";

beforeEach(() => resetSchool());

describe("not connected", () => {
  test("status says exactly what is missing; nothing is counted or scheduled", async () => {
    const h = harness();
    const st = await h.service.status();
    expect(st.connected).toBe(false);
    expect(st.classroom).toMatchObject({ id: "classroom", label: "Google Classroom", state: "needs_setup", detail: "School Google account not connected.", account: null, syncing: false, lastSuccessAt: null, lastAttemptAt: null, lastError: null, nextSyncAt: null, courses: 0, assignments: 0 });
    expect(st.classroom.missing).toEqual(["Enable the Classroom API.", "Connect Google Classroom."]);
    expect(st.powerschool).toMatchObject({ state: "needs_setup", signinInProgress: false, nextSyncAt: null });
    expect(st.counts).toEqual({ todo: 0, dueSoon: 0, dueToday: 0, overdue: 0, courses: 0 });
    expect(st.reminders).toEqual({ enabled: true, digestTime: "15:30", leadHours: [24, 2], tag: "🎓 SCHOOL", channel: "telegram", channelReady: true, channelDetail: null, lastSentAt: null, lastError: null });
    expect(st.powerschoolSettings).toEqual({ url: "https://oldsaybrookschools.powerschool.com", autoRenewSession: false, debugCapture: false });
    expect(st.timezone).toBe(TZ);
  });

  test("the overview is empty but well formed", async () => {
    const h = harness();
    const o = await h.service.overview();
    expect(o.generatedAt).toBe(T0);
    expect(o.todo).toEqual({ today: [], tomorrow: [], week: [], later: [], noDue: [] });
    expect(o.overdue).toEqual({ total: 0, courses: [] });
    expect(o.grades).toMatchObject({ source: "none", classes: [], recentChanges: [] });
    expect(h.service.assignments()).toEqual({ total: 0, assignments: [] });
  });

  test("the poller and a manual sync both skip cleanly", async () => {
    const h = harness();
    await h.service.tick();
    expect(h.classroom.calls + h.powerschool.calls).toBe(0);
    const r = await h.service.sync("all");
    expect(r.ok).toBe(true);
    expect(r.classroom).toBe("skipped: School Google account not connected.");
    expect(r.powerschool).toBe("skipped: Not signed in to PowerSchool yet.");
    expect(h.classroom.calls + h.powerschool.calls).toBe(0);
    expect(store.getSyncState("classroom").lastAttemptAt).toBeNull(); // nothing recorded
    expect(h.outbox).toEqual([]);
  });
});

describe("first sync with a backlog", () => {
  test("ONE Telegram summary, then silence", async () => {
    const h = harness();
    h.classroom.state = READY;
    h.classroom.result = classroomData(backlog(T0));
    await h.service.tick();
    expect(h.classroom.calls).toBe(1);
    expect(h.outbox).toHaveLength(1);
    expect(h.outbox[0]!.channel).toBe("telegram");
    expect(h.outbox[0]!.text.split("\n").slice(0, 3)).toEqual(["🎓 SCHOOL", "Google Classroom", "Connected. 2 to do, 16 overdue across 3 courses."]);
    expect(store.getSyncState("classroom").seededAt).toBe(T0);

    // Every later pass of the day: no message about the backlog (the digest is its own rule).
    for (let m = 1; m <= 300; m += 7) {
      h.clock.now = T0 + m * MIN;
      await h.service.tick();
    }
    expect(h.outbox).toHaveLength(1);
  });

  test("status, counts and overview reflect the synced data", async () => {
    const h = harness();
    h.classroom.state = READY;
    h.classroom.result = classroomData(backlog(T0));
    const r = await h.service.sync("classroom");
    expect(r).toMatchObject({ ok: true, classroom: "synced 3 courses, 19 assignments", powerschool: "not requested" });
    expect(r.status.connected).toBe(true);
    expect(r.status.counts).toEqual({ todo: 2, dueSoon: 0, dueToday: 0, overdue: 16, courses: 3 });
    expect(r.status.classroom).toMatchObject({ state: "ready", lastSuccessAt: T0, lastAttemptAt: T0, courses: 3, assignments: 19, nextSyncAt: T0 + 30 * MIN });
    expect(r.status.reminders.lastSentAt).toBe(T0);

    const o = await h.service.overview();
    expect(o.todo.week.map((a) => a.title)).toEqual(["Unit 5 Test"]); // Sunday: still this week
    expect(o.todo.later).toEqual([]);
    expect(o.todo.noDue.map((a) => a.id)).toEqual(["nodue"]);
    expect(o.overdue.total).toBe(16);
    expect(o.overdue.courses.map((g) => [g.courseName, g.items.length])).toEqual([
      ["Algebra II", 6], // holds the oldest item overall (late15)
      ["Chemistry", 5],
      ["English 10", 5],
    ]);
    const algebra = o.overdue.courses[0]!.items.map((a) => a.dueAt!);
    expect(algebra).toEqual([...algebra].sort((a, b) => a - b)); // oldest first
    expect(o.overdue.courses[0]!.items[0]!.link).toContain("classroom.google.com");

    expect(h.service.assignments({ status: "overdue", course: "chem" }).total).toBe(5);
    expect(h.service.assignments({ status: "done" }).assignments.map((a) => a.id)).toEqual(["done"]);
    expect(h.service.assignments({ dueWithinHours: 96 }).assignments.map((a) => a.id)).toEqual(["next"]);
    expect(h.service.assignments({ status: "all", limit: 5 })).toMatchObject({ total: 19 });
  });

  test("work that vanishes from Classroom disappears from the views", async () => {
    const h = harness();
    h.classroom.state = READY;
    h.classroom.result = classroomData(backlog(T0));
    await h.service.sync("classroom");
    h.classroom.result = classroomData(backlog(T0).filter((a) => a.id !== "late0"));
    h.clock.now = T0 + HOUR_MS;
    const r = await h.service.sync("classroom");
    expect(r.status.counts.overdue).toBe(15);
  });
});

describe("sync loop", () => {
  test("Classroom every 30 minutes, measured from the last attempt", async () => {
    const h = harness();
    h.classroom.state = READY;
    for (let m = 0; m <= 90; m++) {
      h.clock.now = T0 + m * MIN;
      await h.service.tick();
    }
    expect(h.classroom.calls).toBe(4); // 0, 30, 60, 90 minutes
  });

  test("a failing Classroom is still only tried every 30 minutes", async () => {
    const h = harness();
    h.classroom.state = READY;
    h.classroom.result = new SchoolSyncError("Google Classroom is busy", "transient", false);
    for (let m = 0; m < 60; m++) {
      h.clock.now = T0 + m * MIN;
      await h.service.tick();
    }
    expect(h.classroom.calls).toBe(2);
    const st = await h.service.status();
    expect(st.classroom).toMatchObject({ state: "error", detail: "Google Classroom is busy", lastError: "Google Classroom is busy", lastSuccessAt: null });
    expect(h.outbox).toEqual([]); // transient trouble is never messaged
  });

  test("PowerSchool: at most every 2 hours and only between 06:00 and 22:00 local", async () => {
    const h = harness();
    h.powerschool.state = READY;
    const at: string[] = [];
    const orig = h.powerschool.sync.bind(h.powerschool);
    h.powerschool.sync = async () => {
      at.push(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false }).format(h.clock.now));
      return orig();
    };
    // From 05:00 Thursday to 05:00 Friday, one pass a minute.
    for (let t = ny(2026, 12, 10, 5, 0); t <= ny(2026, 12, 11, 5, 0); t += MIN) {
      h.clock.now = t;
      await h.service.tick();
    }
    expect(at).toEqual(["06:00", "08:00", "10:00", "12:00", "14:00", "16:00", "18:00", "20:00"]);
    // 22:00 would be the next slot: outside the window, so it waits for 06:00.
    h.clock.now = ny(2026, 12, 11, 6, 0);
    await h.service.tick();
    expect(at.at(-1)).toBe("06:00");
    expect((await h.service.status()).powerschool.nextSyncAt).toBe(ny(2026, 12, 11, 8, 0));
  });

  test("a manual sync bypasses the throttle and the night window", async () => {
    const h = harness();
    h.powerschool.state = READY;
    h.classroom.state = READY;
    h.clock.now = ny(2026, 12, 10, 23, 30);
    await h.service.tick();
    expect(h.powerschool.calls).toBe(0);
    expect(h.classroom.calls).toBe(1);
    await h.service.sync("all");
    await h.service.sync("all");
    expect(h.powerschool.calls).toBe(2);
    expect(h.classroom.calls).toBe(3);
  });

  test("overlapping runs are guarded: concurrent callers share one fetch, a second pass does not stack", async () => {
    const h = harness();
    h.classroom.state = READY;
    let release!: () => void;
    h.classroom.gate = new Promise<void>((r) => (release = r));
    const a = h.service.sync("classroom");
    const b = h.service.sync("classroom");
    const tickA = h.service.tick();
    const tickB = h.service.tick();
    await h.flush();
    expect(h.classroom.calls).toBe(1);
    expect((await h.service.status()).classroom.syncing).toBe(true);
    release();
    const [ra, rb] = await Promise.all([a, b, tickA, tickB]);
    expect(ra.classroom).toBe(rb.classroom);
    expect(h.classroom.calls).toBe(1);
    expect((await h.service.status()).classroom.syncing).toBe(false);
  });

  test("every sync and status change is broadcast for the UI", async () => {
    const h = harness();
    h.classroom.state = READY;
    await h.service.sync("classroom");
    expect(h.events).toContain("sync_started");
    expect(h.events).toContain("sync_finished");
  });

  test("a provider that throws something unexpected does not break the loop", async () => {
    const h = harness();
    h.classroom.state = READY;
    h.classroom.result = new TypeError("Cannot read properties of undefined");
    await h.service.tick();
    const st = store.getSyncState("classroom");
    expect(st.lastErrorCode).toBe("transient");
    expect(st.lastError).toContain("Sync failed: Cannot read properties of undefined");
    h.classroom.result = classroomData([]);
    h.clock.now = T0 + 31 * MIN;
    await h.service.tick();
    expect(store.getSyncState("classroom").lastError).toBeNull();
  });
});

describe("connection trouble", () => {
  test("a revoked Classroom token: one notice, status needs_signin, recovery clears it", async () => {
    const h = harness();
    h.classroom.state = READY;
    h.classroom.result = classroomData([work("a", T0 + 5 * DAY_MS)]);
    await h.service.tick(); // first sync + "Connected"
    expect(h.outbox).toHaveLength(1);

    h.classroom.result = new SchoolSyncError("Google no longer accepts the saved sign-in for the school account (invalid_grant).", "needs_signin");
    for (let m = 30; m <= 150; m += 30) {
      h.clock.now = T0 + m * MIN;
      await h.service.tick();
    }
    const trouble = h.outbox.filter((m) => m.text.includes("needs you"));
    expect(trouble).toHaveLength(1);
    expect(trouble[0]!.text).toContain("invalid_grant");
    const st = await h.service.status();
    expect(st.classroom).toMatchObject({ state: "needs_signin", detail: "Google no longer accepts the saved sign-in for the school account (invalid_grant).", missing: [] });
    expect(st.connected).toBe(true); // the last good data is still shown

    h.classroom.result = classroomData([work("a", T0 + 5 * DAY_MS)]);
    h.clock.now = T0 + 180 * MIN;
    await h.service.tick();
    expect((await h.service.status()).classroom).toMatchObject({ state: "ready", lastError: null });
    expect(h.outbox.filter((m) => m.text.includes("needs you"))).toHaveLength(1);
  });

  test("an expired PowerSchool session: one notice, and the poller stops opening the browser until the owner signs in", async () => {
    const h = harness();
    h.powerschool.state = READY;
    await h.service.tick();
    expect(h.powerschool.calls).toBe(1);
    h.powerschool.result = new SchoolSyncError("PowerSchool session expired (the portal showed its public sign-in page). Open the School page and press Sign in to PowerSchool again.", "needs_signin");
    for (let hr = 2; hr <= 10; hr += 2) {
      h.clock.now = T0 + hr * HOUR_MS;
      await h.service.tick();
    }
    expect(h.powerschool.calls).toBe(2); // tried once, then left alone
    expect(h.outbox.filter((m) => m.text.includes("PowerSchool needs you"))).toHaveLength(1);
    const st = await h.service.status();
    expect(st.powerschool).toMatchObject({ state: "needs_signin", nextSyncAt: null });

    // With automatic renewal switched on, the retry IS the renewal attempt.
    h.settings.set(SCHOOL_KEYS.autoRenewSession, true);
    h.clock.now = T0 + 13 * HOUR_MS; // 11 PM: outside the window
    await h.service.tick();
    expect(h.powerschool.calls).toBe(2);
    h.clock.now = ny(2026, 12, 11, 6, 0);
    await h.service.tick();
    expect(h.powerschool.calls).toBe(3);
  });

  test("an unrecognised portal layout is shown as an error with its text, not as emptiness", async () => {
    const h = harness();
    h.powerschool.state = READY;
    h.powerschool.result = new SchoolSyncError("parsed 0 classes, portal layout not recognised (no table with a Course column or score links was found).", "layout");
    await h.service.sync("powerschool");
    const st = await h.service.status();
    expect(st.powerschool.state).toBe("error");
    expect(st.powerschool.detail).toContain("parsed 0 classes, portal layout not recognised");
    expect(st.connected).toBe(false);
  });
});

describe("delivery", () => {
  test("a failed delivery records nothing and is retried later, once", async () => {
    const h = harness();
    h.classroom.state = READY;
    h.classroom.result = classroomData(backlog(T0));
    h.net.failSend = "No telegram recipient is paired yet";
    await h.service.tick();
    expect(h.outbox).toEqual([]);
    expect(store.getSyncState("classroom").seededAt).toBeNull();
    expect(store.notificationKeys().size).toBe(0);
    expect((await h.service.status()).reminders.lastError).toBe("No telegram recipient is paired yet");

    // Not hammered every minute while it keeps failing.
    let attempts = 0;
    const failing = h.net.failSend;
    h.net.failSend = null;
    const realSend = h.outbox.push.bind(h.outbox);
    h.outbox.push = (...items) => {
      attempts++;
      return realSend(...items);
    };
    h.clock.now = T0 + 5 * MIN;
    await h.service.tick();
    expect(attempts).toBe(0); // still inside the retry delay
    expect(failing).toBeTruthy();

    h.clock.now = T0 + DELIVERY_RETRY_MS + MIN;
    await h.service.tick();
    expect(h.outbox).toHaveLength(1);
    expect(h.outbox[0]!.text).toContain("Connected. 2 to do, 16 overdue");
    expect((await h.service.status()).reminders.lastError).toBeNull();
    h.clock.now += MIN;
    await h.service.tick();
    expect(h.outbox).toHaveLength(1);
  });

  test("master switch off: nothing is sent, the backlog is still seeded, switching on does not flood", async () => {
    const h = harness();
    h.settings.set(SCHOOL_KEYS.remindersEnabled, false);
    h.classroom.state = READY;
    h.classroom.result = classroomData([...backlog(T0), work("soon", T0 + HOUR_MS)]);
    await h.service.tick();
    expect(h.outbox).toEqual([]);
    expect(store.getSyncState("classroom").seededAt).toBe(T0);
    expect((await h.service.status()).reminders).toMatchObject({ enabled: false, lastSentAt: null });

    h.clock.now = T0 + 2 * HOUR_MS; // "soon" went overdue while reminders were off
    await h.service.tick();
    expect(h.outbox).toEqual([]);

    h.settings.set(SCHOOL_KEYS.remindersEnabled, true);
    h.clock.now = T0 + 2 * HOUR_MS + MIN;
    await h.service.tick();
    expect(h.outbox).toEqual([]);
  });

  test("quiet hours hold messages until they end", async () => {
    const h = harness();
    h.classroom.state = READY;
    const due = ny(2026, 12, 11, 23, 30); // the 24 h lead falls at 23:30 Thursday, inside 23:00–07:30
    h.classroom.result = classroomData([work("essay", due, { title: "Analytical Essay", courseName: "English 10" })]);
    await h.service.tick(); // connected
    h.outbox.length = 0;
    store.markNotified([{ key: "digest:2026-12-10", kind: "digest" }, { key: "digest:2026-12-11", kind: "digest" }], T0, false);

    for (const t of [ny(2026, 12, 10, 23, 31), ny(2026, 12, 11, 2, 0), ny(2026, 12, 11, 7, 29)]) {
      h.clock.now = t;
      await h.service.tick();
    }
    expect(h.outbox).toEqual([]);
    h.clock.now = ny(2026, 12, 11, 7, 30);
    await h.service.tick();
    expect(h.outbox).toHaveLength(1);
    expect(h.outbox[0]!.text).toBe(["🎓 SCHOOL", "Due soon", "• English 10: Analytical Essay — due today 11:30 PM (in 16 h)", "  https://classroom.google.com/c/c1/a/essay/details"].join("\n"));
  });

  test("a snooze (pulse.quietUntil) holds messages too", async () => {
    const h = harness();
    h.classroom.state = READY;
    h.classroom.result = classroomData([work("a", T0 + DAY_MS)]);
    h.settings.set("pulse.quietUntil", T0 + HOUR_MS);
    await h.service.tick();
    expect(h.outbox).toEqual([]);
    h.clock.now = T0 + HOUR_MS + MIN;
    await h.service.tick();
    expect(h.outbox).toHaveLength(1);
  });

  test("the test message carries the tag and goes through the same sender", async () => {
    const h = harness();
    h.settings.set(SCHOOL_KEYS.tag, "📚 HOMEWORK");
    expect(await h.service.testReminder()).toEqual({ ok: true });
    expect(h.outbox).toEqual([{ channel: "telegram", text: "📚 HOMEWORK\nTest message. School reminders will arrive in this chat." }]);
    h.net.failSend = "channel \"telegram\" is not running: needs_setup";
    expect(await h.service.testReminder()).toEqual({ ok: false, error: "channel \"telegram\" is not running: needs_setup" });
  });

  test("an unpaired reminder channel is reported in the status", async () => {
    const h = harness();
    h.net.channelReady = false;
    expect((await h.service.status()).reminders).toMatchObject({ channelReady: false, channelDetail: "No Telegram chat is paired yet." });
  });
});

describe("PowerSchool grades", () => {
  const grades = (q2: [string, number]) => ({
    courses: [{ id: "frn1", name: "Algebra II", teacher: "Okafor, Samuel", period: "2(A-B)", currentTerm: "Q2", absences: 1, tardies: 2 }],
    assignments: [
      work("ps1", ny(2026, 12, 4), { courseId: "frn1", link: null, submissionState: null, dueDateOnly: true, term: "Q2", category: "Quizzes", scoreText: "7.5/10", percent: 75, letter: "C", title: "Unit 5 Quiz" }),
      work("ps2", ny(2026, 12, 2), { courseId: "frn1", link: null, submissionState: null, dueDateOnly: true, term: "Q2", category: "Homework", scoreText: "0/10", percent: 0, letter: "F", missing: true, title: "5.3 Factoring Practice" }),
    ],
    grades: [
      { courseId: "frn1", courseName: "Algebra II", term: "Q1", letter: "B", percent: 84 },
      { courseId: "frn1", courseName: "Algebra II", term: "Q2", letter: q2[0], percent: q2[1] },
    ],
    complete: [{ courseId: "frn1", term: "Q2" }],
    warnings: [],
  });

  test("first sync: one summary; a later change: one short old -> new message", async () => {
    const h = harness();
    h.powerschool.state = READY;
    h.powerschool.result = grades(["C+", 78]);
    await h.service.tick();
    expect(h.outbox.map((m) => m.text)).toEqual(["🎓 SCHOOL\nPowerSchool\nConnected. Watching grades for 1 class. 1 assignment flagged missing there.\nI will message you when a grade changes."]);

    h.powerschool.result = grades(["B-", 81.5]);
    h.clock.now = T0 + 2 * HOUR_MS;
    await h.service.tick();
    expect(h.outbox).toHaveLength(2);
    expect(h.outbox[1]!.text).toBe("🎓 SCHOOL\nGrade update\n• Algebra II Q2: C+ 78% -> B- 81.5%");

    h.clock.now = T0 + 4 * HOUR_MS;
    await h.service.tick(); // same grades again
    expect(h.outbox.filter((m) => m.text.includes("Grade update"))).toHaveLength(1);
  });

  test("the grades view is official PowerSchool data with terms, scores and missing counts", async () => {
    const h = harness();
    h.powerschool.state = READY;
    h.powerschool.result = grades(["C+", 78]);
    await h.service.sync("powerschool");
    const g = h.service.grades();
    expect(g.source).toBe("powerschool");
    expect(g.classes).toHaveLength(1);
    expect(g.classes[0]).toMatchObject({ courseName: "Algebra II", teacher: "Okafor, Samuel", period: "2(A-B)", absences: 1, tardies: 2, missing: 1 });
    expect(g.classes[0]!.terms).toEqual([
      { term: "Q1", letter: "B", percent: 84 },
      { term: "Q2", letter: "C+", percent: 78, current: true },
    ]);
    expect(g.classes[0]!.recentScores.map((a) => [a.title, a.scoreText, a.status])).toEqual([
      ["Unit 5 Quiz", "7.5/10", "done"],
      ["5.3 Factoring Practice", "0/10", "overdue"],
    ]);
    // Without Classroom, PowerSchool's missing flags fill the overdue view and the indicator.
    const o = await h.service.overview();
    expect(o.overdue.total).toBe(1);
    expect(o.overdue.courses[0]!.items[0]!.title).toBe("5.3 Factoring Practice");
    expect(o.status.counts.overdue).toBe(1);
    expect(o.todo.today).toEqual([]); // gradebook rows are never to-dos
  });

  test("without PowerSchool the grades fall back to returned Classroom work and say so", async () => {
    const h = harness();
    h.classroom.state = READY;
    h.classroom.result = classroomData([work("r1", T0 - DAY_MS, { submissionState: "RETURNED", assignedGrade: 18, maxPoints: 20, updatedAt: T0 - HOUR_MS }), work("r2", T0 + DAY_MS)]);
    await h.service.sync("classroom");
    const g = h.service.grades();
    expect(g.source).toBe("classroom");
    expect(g.note).toBe("PowerSchool is not connected, so these are grades returned in Google Classroom, not official term grades.");
    expect(g.classes[0]!.recentScores.map((a) => [a.id, a.scoreText, a.percent])).toEqual([["r1", "18/20", 90]]);
  });
});

describe("connections", () => {
  test("Classroom connect: the URL of the school OAuth flow, or what is missing", () => {
    const h = harness();
    expect(h.service.classroomConnect().url).toBe(SCHOOL_OAUTH_START);
    expect(SCHOOL_OAUTH_START).toBe("/oauth/google/start?account=school");
    h.auth.configured = false;
    const r = h.service.classroomConnect();
    expect(r.url).toBeNull();
    expect(r.message).toContain("Settings → Google");
  });

  test("a completed consent stores the tokens and syncs in the background", async () => {
    const h = harness();
    h.settings.set(SCHOOL_KEYS.classroomConnectError, "an older failure");
    h.classroom.result = classroomData([work("a", T0 + DAY_MS)]);
    await h.service.completeClassroomConnect("auth-code-1");
    expect(h.auth.exchanged).toEqual(["auth-code-1"]);
    expect(h.settings.get(SCHOOL_KEYS.classroomConnectError)).toBeNull();
    await h.flush();
    await h.flush();
    expect(h.classroom.calls).toBe(1);
    expect(h.events).toContain("classroom_connected");
    expect(h.outbox[0]!.text).toContain("Connected. 1 to do, 0 overdue");
  });

  test("a failed exchange or a denied consent keeps the actionable text for the page", async () => {
    const h = harness();
    h.auth.exchangeError = new Error("invalid_grant");
    await expect(h.service.completeClassroomConnect("bad")).rejects.toThrow("translated: invalid_grant");
    expect(h.settings.get(SCHOOL_KEYS.classroomConnectError)).toBe("translated: invalid_grant");
    expect(h.classroom.calls).toBe(0);

    expect(h.service.failClassroomConnect("access_denied", "admin_policy_enforced")).toBe("consent: access_denied (admin_policy_enforced)");
    expect(h.settings.get(SCHOOL_KEYS.classroomConnectError)).toBe("consent: access_denied (admin_policy_enforced)");
  });

  test("disconnecting Classroom forgets its data; reconnecting sends a fresh summary, not the backlog", async () => {
    const h = harness();
    h.classroom.state = READY;
    h.classroom.result = classroomData(backlog(T0));
    await h.service.sync("classroom");
    const st = await h.service.disconnectClassroom();
    expect(h.auth.disconnected).toBe(1);
    expect(st.connected).toBe(false);
    expect(st.counts.overdue).toBe(0);

    h.classroom.state = READY;
    h.clock.now = T0 + HOUR_MS;
    await h.service.sync("classroom");
    expect(h.outbox.map((m) => m.text.split("\n")[2])).toEqual(["Connected. 2 to do, 16 overdue across 3 courses.", "Connected. 2 to do, 16 overdue across 3 courses."]);
  });

  test("PowerSchool sign-in: returns at once, then marks the source connected and syncs", async () => {
    const h = harness();
    h.powerschool.sync = async function (this: FakePortal) {
      this.calls++;
      return { courses: [{ id: "frn1", name: "Algebra II" }], assignments: [], grades: [], complete: [], warnings: [] };
    }.bind(h.powerschool);
    // Like the real provider, the fake portal is "ready" once the connected flag is set.
    const before = h.powerschool.state;
    h.powerschool.status = () => (h.settings.get(SCHOOL_KEYS.powerschoolConnected) === true ? READY : before);
    const r = await h.service.powerschoolSignin();
    expect(r.started).toBe(true);
    expect(r.message).toContain("Chrome window");
    await h.service.signinSettled();
    expect(h.powerschool.signins).toBe(1);
    expect(h.settings.get(SCHOOL_KEYS.powerschoolConnected)).toBe(true);
    expect(h.powerschool.calls).toBe(1);
    expect(h.events).toContain("powerschool_signin_started");
    expect(h.events).toContain("powerschool_signin_finished");
  });

  test("a sign-in that is not finished leaves the source unconnected", async () => {
    const h = harness();
    h.powerschool.outcome = { ok: false, message: "Sign-in was not finished within 5 minutes; the window was closed." };
    await h.service.powerschoolSignin();
    await h.service.signinSettled();
    expect(h.settings.get(SCHOOL_KEYS.powerschoolConnected)).toBeUndefined();
    expect(h.powerschool.calls).toBe(0);
  });

  test("sign-in is refused without Chrome, while a window is open, or during a portal sync", async () => {
    const h = harness();
    h.powerschool.state = { state: "unavailable", detail: "Google Chrome is not installed on this Mac, so PowerSchool cannot be read.", missing: [], account: null };
    expect(await h.service.powerschoolSignin()).toMatchObject({ started: false, message: "Google Chrome is not installed on this Mac, so PowerSchool cannot be read." });

    h.powerschool.state = READY;
    h.powerschool.signinInProgress = true;
    expect((await h.service.powerschoolSignin()).started).toBe(false);
    h.powerschool.signinInProgress = false;

    let release!: () => void;
    h.powerschool.gate = new Promise<void>((r) => (release = r));
    const running = h.service.sync("powerschool");
    await h.flush();
    const refused = await h.service.powerschoolSignin();
    expect(refused).toMatchObject({ started: false, message: "A PowerSchool sync is running. Try again in a minute." });
    expect(h.powerschool.signins).toBe(0);
    release();
    await running;
  });

  test("disconnecting PowerSchool clears the flag and its data", async () => {
    const h = harness();
    h.powerschool.state = READY;
    h.powerschool.result = { courses: [{ id: "frn1", name: "Algebra II" }], assignments: [], grades: [{ courseId: "frn1", courseName: "Algebra II", term: "Q2", letter: "B", percent: 85 }], complete: [], warnings: [] };
    await h.service.sync("powerschool");
    await h.service.disconnectPowerschool();
    expect(h.settings.get(SCHOOL_KEYS.powerschoolConnected)).toBe(false);
    expect(store.latestGrades("powerschool")).toEqual([]);
  });
});

describe("settings", () => {
  test("reminder settings round-trip through the status", async () => {
    const h = harness();
    const st = await h.service.updateSettings({ reminders: { enabled: false, digestTime: "07:45", leadHours: [2, 48, 2, 6], tag: "📚 HW" } });
    expect(st.reminders).toMatchObject({ enabled: false, digestTime: "07:45", leadHours: [48, 6, 2], tag: "📚 HW" });
    expect(h.events).toContain("settings");
    expect((await h.service.updateSettings({ reminders: { leadHours: [] } })).reminders.leadHours).toEqual([]);
  });

  test("the portal address is normalised to its origin; moving it means signing in again", async () => {
    const h = harness();
    h.settings.set(SCHOOL_KEYS.powerschoolConnected, true);
    store.applySync("powerschool", { courses: [{ id: "x", name: "Art" }], assignments: [], grades: [], complete: [], warnings: [] }, T0);
    // Same origin written differently: nothing is reset.
    await h.service.updateSettings({ powerschool: { url: "https://oldsaybrookschools.powerschool.com/public/home.html", debugCapture: true } });
    expect(h.settings.get(SCHOOL_KEYS.powerschoolConnected)).toBe(true);
    expect(store.listCourses("powerschool")).toHaveLength(1);

    const st = await h.service.updateSettings({ powerschool: { url: "otherdistrict.powerschool.com" } });
    expect(st.powerschoolSettings).toEqual({ url: "https://otherdistrict.powerschool.com", autoRenewSession: false, debugCapture: true });
    expect(h.settings.get(SCHOOL_KEYS.powerschoolConnected)).toBe(false);
    expect(store.listCourses("powerschool")).toEqual([]);
  });

  test("an unusable portal address is rejected and changes nothing", async () => {
    const h = harness();
    await expect(h.service.updateSettings({ powerschool: { url: "http://insecure.example" } })).rejects.toThrow("https URL");
    await expect(h.service.updateSettings({ powerschool: { url: "https://user:pw@portal.example" } })).rejects.toThrow("https URL");
    expect((await h.service.status()).powerschoolSettings.url).toBe("https://oldsaybrookschools.powerschool.com");
  });
});
