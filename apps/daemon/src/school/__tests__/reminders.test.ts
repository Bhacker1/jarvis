// The reminder rules, driven with a fake clock. planReminders is pure, so the
// "service" here is ten lines: deliver every message, remember its keys, mark
// seeded sources. Timezone is passed in (America/New_York), never hard-coded
// in the engine.
import { describe, expect, test } from "bun:test";
import { digestDue, GRADE_NOTE_MAX_AGE_MS, keys, planReminders, type ReminderAssignment, type ReminderGradeChange, type ReminderNewScore, type ReminderState } from "../reminders";
import { DAY_MS, HOUR_MS, localWeekday, zonedEpoch } from "../time";

const TZ = "America/New_York";
const ny = (y: number, m: number, d: number, h = 0, min = 0) => zonedEpoch(y, m, d, h, min, TZ);
const MIN = 60_000;
/** Thursday 10 December 2026, 10:00 in New York. */
const THU_10AM = ny(2026, 12, 10, 10, 0);

function assignment(id: string, dueAt: number | null, over: Partial<ReminderAssignment> = {}): ReminderAssignment {
  return { id, courseId: "c1", courseName: "Algebra II", title: `Assignment ${id}`, dueAt, link: `https://classroom.google.com/c/c1/a/${id}/details`, status: "todo", ...over };
}

/** A mutable world the fake clock moves through. */
class World {
  now = THU_10AM;
  quiet = false;
  enabled = true;
  leadHours = [24, 2];
  digestTime = "15:30";
  classroom = { synced: true, seeded: true, courses: 5, trouble: null as ReminderState["classroom"]["trouble"] };
  powerschool = { synced: false, seeded: false, courses: 0, trouble: null as ReminderState["powerschool"]["trouble"] };
  items: ReminderAssignment[] = [];
  gradeChanges: ReminderGradeChange[] = [];
  newScores: ReminderNewScore[] = [];
  powerschoolMissing = 0;
  sent = new Set<string>();
  lastDigestAt: number | null = null;
  outbox: { kind: string; text: string }[] = [];

  state(): ReminderState {
    return {
      now: this.now,
      tz: TZ,
      enabled: this.enabled,
      quiet: this.quiet,
      tag: "🎓 SCHOOL",
      leadHours: this.leadHours,
      digestTime: this.digestTime,
      classroom: this.classroom,
      powerschool: this.powerschool,
      // Status is derived from the clock exactly as the store does it.
      assignments: this.items.map((a) => ({ ...a, status: a.status === "done" ? "done" : a.dueAt !== null && a.dueAt < this.now ? "overdue" : "todo" })),
      gradeChanges: this.gradeChanges,
      newScores: this.newScores,
      powerschoolMissing: this.powerschoolMissing,
      sent: this.sent,
      lastDigestAt: this.lastDigestAt,
    };
  }

  /** One pass of the poller at the current time; returns what was sent in this pass. */
  pass(): { kind: string; text: string }[] {
    const plan = planReminders(this.state());
    for (const k of plan.silent) this.sent.add(k.key);
    const out: { kind: string; text: string }[] = [];
    for (const m of plan.messages) {
      out.push({ kind: m.kind, text: m.text });
      for (const k of m.keys) {
        this.sent.add(k.key);
        if (k.kind === "digest") this.lastDigestAt = this.now;
      }
      for (const s of m.seeds) this[s].seeded = true;
    }
    this.outbox.push(...out);
    return out;
  }

  at(ms: number): this {
    this.now = ms;
    return this;
  }
}

describe("fixtures", () => {
  test("the fake clock starts on a Thursday in New York", () => {
    expect(localWeekday(THU_10AM, TZ)).toBe(4);
    expect(new Date(THU_10AM).toISOString()).toBe("2026-12-10T15:00:00.000Z");
  });
});

describe("first sync / backlog", () => {
  function backlog(): World {
    const w = new World();
    w.classroom.seeded = false;
    // 16 overdue across three courses, like the owner's real backlog.
    for (let i = 0; i < 16; i++) {
      const course = ["Algebra II", "English 10", "Chemistry"][i % 3]!;
      w.items.push(assignment(`late${i}`, THU_10AM - (i + 1) * DAY_MS, { courseId: `c${i % 3}`, courseName: course }));
    }
    w.items.push(assignment("soon", THU_10AM + 90 * MIN, { title: "Unit 5 Quiz" })); // inside both lead times
    w.items.push(assignment("tomorrow", THU_10AM + 20 * HOUR_MS)); // inside the 24 h lead
    w.items.push(assignment("nextweek", THU_10AM + 6 * DAY_MS));
    w.items.push(assignment("nodue", null));
    w.items.push(assignment("done", THU_10AM - DAY_MS, { status: "done" }));
    return w;
  }

  test("ONE summary, not one message per overdue item", () => {
    const w = backlog();
    const sent = w.pass();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.kind).toBe("connected");
    const lines = sent[0]!.text.split("\n");
    expect(lines[0]).toBe("🎓 SCHOOL");
    expect(lines[1]).toBe("Google Classroom");
    expect(lines[2]).toBe("Connected. 4 to do, 16 overdue across 5 courses.");
    expect(sent[0]!.text).toContain("Next up:");
    expect(sent[0]!.text).toContain("Unit 5 Quiz");
    expect(sent[0]!.text).not.toContain("Assignment late3"); // the backlog itself is not listed
  });

  test("the backlog is seeded silently: nothing about it is ever announced afterwards", () => {
    const w = backlog();
    w.pass();
    expect(w.classroom.seeded).toBe(true);
    for (let i = 0; i < 16; i++) expect(w.sent.has(keys.overdue({ id: `late${i}`, dueAt: THU_10AM - (i + 1) * DAY_MS }))).toBe(true);
    // Lead times that had already passed at connect time are seeded too.
    expect(w.sent.has(keys.due(24, { id: "soon", dueAt: THU_10AM + 90 * MIN }))).toBe(true);
    expect(w.sent.has(keys.due(2, { id: "soon", dueAt: THU_10AM + 90 * MIN }))).toBe(true);
    expect(w.sent.has(keys.due(24, { id: "tomorrow", dueAt: THU_10AM + 20 * HOUR_MS }))).toBe(true);
    expect(w.sent.has(keys.due(2, { id: "tomorrow", dueAt: THU_10AM + 20 * HOUR_MS }))).toBe(false);

    expect(w.at(THU_10AM + MIN).pass()).toEqual([]);
    expect(w.at(THU_10AM + 30 * MIN).pass()).toEqual([]);
  });

  test("after seeding only NEW events are announced", () => {
    const w = backlog();
    w.pass();
    // "soon" crosses its due time 90 minutes later: that is new.
    const sent = w.at(THU_10AM + 91 * MIN).pass();
    expect(sent.map((m) => m.kind)).toEqual(["overdue"]);
    expect(sent[0]!.text).toContain("Unit 5 Quiz");
    expect(sent[0]!.text).not.toContain("late0");
  });

  test("connecting after today's digest time does not send a digest a minute later", () => {
    const w = backlog().at(ny(2026, 12, 10, 16, 0));
    expect(w.pass().map((m) => m.kind)).toEqual(["connected"]);
    expect(w.at(ny(2026, 12, 10, 16, 1)).pass()).toEqual([]);
    // The next weekday's digest is the first one.
    expect(w.at(ny(2026, 12, 11, 15, 30)).pass().map((m) => m.kind)).toEqual(["digest"]);
  });

  test("PowerSchool's first sync gets its own single summary", () => {
    const w = new World();
    w.powerschool = { synced: true, seeded: false, courses: 6, trouble: null };
    w.powerschoolMissing = 2;
    w.gradeChanges.push({ id: 1, courseName: "English 10", term: "Q2", oldLetter: null, oldPercent: null, newLetter: "B+", newPercent: 88, at: w.now });
    const sent = w.pass();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toBe("🎓 SCHOOL\nPowerSchool\nConnected. Watching grades for 6 classes. 2 assignments flagged missing there.\nI will message you when a grade changes.");
    expect(w.powerschool.seeded).toBe(true);
  });

  test("a source that never synced produces nothing", () => {
    const w = new World();
    w.classroom = { synced: false, seeded: false, courses: 0, trouble: null };
    w.items.push(assignment("a", THU_10AM - HOUR_MS));
    expect(w.pass()).toEqual([]);
  });
});

describe("due soon", () => {
  test("one nudge at 24 h, one more at 2 h, never repeated", () => {
    const w = new World();
    const due = ny(2026, 12, 11, 23, 59); // Friday 11:59 PM
    w.items.push(assignment("essay", due, { courseName: "English 10", title: "Analytical Essay" }));
    // The daily digests are out of the picture here (they have their own tests below).
    w.sent.add(keys.digest("2026-12-10"));
    w.sent.add(keys.digest("2026-12-11"));

    expect(w.at(due - 30 * HOUR_MS).pass()).toEqual([]);

    // One minute past the 24 h mark is 12:00 AM Friday, so the deadline is already "today".
    const first = w.at(due - 24 * HOUR_MS + MIN).pass();
    expect(first).toHaveLength(1);
    expect(first[0]!.kind).toBe("due_soon");
    expect(first[0]!.text).toBe(
      ["🎓 SCHOOL", "Due soon", "• English 10: Analytical Essay — due today 11:59 PM (in 23 h)", "  https://classroom.google.com/c/c1/a/essay/details"].join("\n"),
    );

    for (let h = 23; h > 2; h--) expect(w.at(due - h * HOUR_MS).pass()).toEqual([]);

    const second = w.at(due - 2 * HOUR_MS).pass();
    expect(second).toHaveLength(1);
    expect(second[0]!.text).toContain("due today 11:59 PM (in 2 h)");
    expect(w.at(due - HOUR_MS).pass()).toEqual([]);
    expect(w.at(due - MIN).pass()).toEqual([]);
  });

  test("several crossing in the same pass are batched into one message, earliest first", () => {
    const w = new World();
    w.items.push(assignment("b", THU_10AM + 23 * HOUR_MS, { title: "Second" }));
    w.items.push(assignment("a", THU_10AM + 22 * HOUR_MS, { title: "First" }));
    w.items.push(assignment("c", THU_10AM + 23.5 * HOUR_MS, { title: "Third", courseName: "Chemistry" }));
    w.items.push(assignment("far", THU_10AM + 3 * DAY_MS));
    const sent = w.pass();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text.split("\n")[1]).toBe("Due soon (3)");
    const order = ["First", "Second", "Third"].map((t) => sent[0]!.text.indexOf(t));
    expect(order).toEqual([...order].sort((x, y) => x - y));
    expect(sent[0]!.text).not.toContain("Assignment far");
    expect(w.pass()).toEqual([]);
  });

  test("work first seen inside both lead times gets one nudge, not two", () => {
    const w = new World();
    w.items.push(assignment("late-post", THU_10AM + HOUR_MS));
    expect(w.pass()).toHaveLength(1);
    expect(w.sent.has(keys.due(24, { id: "late-post", dueAt: THU_10AM + HOUR_MS }))).toBe(true);
    expect(w.sent.has(keys.due(2, { id: "late-post", dueAt: THU_10AM + HOUR_MS }))).toBe(true);
    expect(w.at(THU_10AM + 10 * MIN).pass()).toEqual([]);
  });

  test("lead times are configurable; done work and undated work never nudge", () => {
    const w = new World();
    w.leadHours = [48];
    w.items.push(assignment("x", THU_10AM + 40 * HOUR_MS));
    w.items.push(assignment("done", THU_10AM + HOUR_MS, { status: "done" }));
    w.items.push(assignment("nodue", null));
    const sent = w.pass();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("Assignment x");
    expect(sent[0]!.text).not.toContain("Assignment done");
    w.leadHours = [];
    w.items.push(assignment("y", THU_10AM + HOUR_MS));
    expect(w.pass()).toEqual([]); // an empty list switches due-soon nudges off
  });

  test("a moved deadline is a new deadline", () => {
    const w = new World();
    const a = assignment("moved", THU_10AM + 23 * HOUR_MS);
    w.items.push(a);
    expect(w.pass()).toHaveLength(1);
    a.dueAt = THU_10AM + 5 * DAY_MS; // the teacher extended it
    expect(w.at(THU_10AM + HOUR_MS).pass()).toEqual([]);
    expect(w.at(a.dueAt - 23 * HOUR_MS).pass()).toHaveLength(1);
  });
});

describe("newly overdue", () => {
  test("one message when unfinished work crosses its due time, never again", () => {
    const w = new World();
    const due = THU_10AM + 3 * HOUR_MS;
    w.items.push(assignment("hw", due, { title: "5.3 Factoring Practice" }));
    w.at(due - 2 * HOUR_MS).pass(); // the 2 h nudge
    const sent = w.at(due + MIN).pass();
    expect(sent.map((m) => m.kind)).toEqual(["overdue"]);
    expect(sent[0]!.text).toBe(["🎓 SCHOOL", "Now overdue", "• Algebra II: 5.3 Factoring Practice — was due today 1:00 PM", "  https://classroom.google.com/c/c1/a/hw/details"].join("\n"));
    for (const later of [5 * MIN, HOUR_MS, DAY_MS, 9 * DAY_MS]) {
      const again = w.at(due + later).pass();
      expect(again.filter((m) => m.kind === "overdue")).toEqual([]);
    }
  });

  test("turned-in work never becomes overdue", () => {
    const w = new World();
    w.items.push(assignment("hw", THU_10AM + HOUR_MS, { status: "done" }));
    expect(w.at(THU_10AM + 2 * HOUR_MS).pass()).toEqual([]);
  });

  test("several crossing together are one message", () => {
    const w = new World();
    w.sent.add(keys.due(24, { id: "a", dueAt: THU_10AM + MIN }));
    w.sent.add(keys.due(2, { id: "a", dueAt: THU_10AM + MIN }));
    w.items.push(assignment("a", THU_10AM + MIN), assignment("b", THU_10AM + 2 * MIN, { courseName: "Chemistry" }));
    const sent = w.at(THU_10AM + 3 * MIN).pass();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text.split("\n")[1]).toBe("Now overdue (2)");
  });
});

describe("quiet hours", () => {
  test("nothing is sent or recorded while quiet; it is delivered once quiet hours end", () => {
    const w = new World();
    const due = ny(2026, 12, 11, 23, 0); // Friday 11 PM; the 24 h lead falls at 11 PM Thursday, inside quiet hours
    w.items.push(assignment("essay", due));
    w.quiet = true;
    expect(w.at(ny(2026, 12, 10, 23, 5)).pass()).toEqual([]);
    expect(w.at(ny(2026, 12, 11, 3, 0)).pass()).toEqual([]);
    expect(w.sent.size).toBe(0);
    w.quiet = false;
    const sent = w.at(ny(2026, 12, 11, 7, 30)).pass();
    expect(sent.map((m) => m.kind)).toEqual(["due_soon"]);
    expect(sent[0]!.text).toContain("due today 11:00 PM");
  });

  test("a 2 h nudge whose due time passed during quiet hours is skipped; the overdue notice goes out instead", () => {
    const w = new World();
    const due = ny(2026, 12, 11, 6, 0); // due 6 AM Friday, inside quiet hours
    w.items.push(assignment("early", due));
    w.sent.add(keys.due(24, { id: "early", dueAt: due })); // the 24 h nudge went out on Thursday morning
    w.quiet = true;
    expect(w.at(due - 2 * HOUR_MS).pass()).toEqual([]);
    expect(w.at(due + MIN).pass()).toEqual([]);
    w.quiet = false;
    const sent = w.at(ny(2026, 12, 11, 7, 30)).pass();
    expect(sent.map((m) => m.kind)).toEqual(["overdue"]);
    expect(sent[0]!.text).not.toContain("Due soon");
    expect(w.at(ny(2026, 12, 11, 7, 31)).pass()).toEqual([]);
  });
});

describe("daily digest", () => {
  function week(): World {
    const w = new World();
    w.items.push(assignment("today", ny(2026, 12, 10, 23, 59), { title: "Lab Report", courseName: "Chemistry", courseId: "chem" }));
    w.items.push(assignment("tomorrow", ny(2026, 12, 11, 8, 0), { title: "Vocab Quiz", courseName: "English 10", courseId: "eng" }));
    w.items.push(assignment("sunday", ny(2026, 12, 13, 23, 59), { title: "Reading Log", courseName: "English 10", courseId: "eng" }));
    w.items.push(assignment("later", ny(2026, 12, 18, 23, 59), { title: "Project" }));
    w.items.push(assignment("old1", ny(2026, 11, 20, 23, 59), { title: "Oldest Algebra" }));
    w.items.push(assignment("old2", ny(2026, 12, 1, 23, 59), { title: "Newer Algebra" }));
    w.items.push(assignment("old3", ny(2026, 11, 25, 23, 59), { title: "Old English", courseName: "English 10", courseId: "eng" }));
    // Everything above was already announced individually.
    for (const a of w.items) {
      w.sent.add(keys.overdue(a as { id: string; dueAt: number }));
      for (const lead of [24, 2]) w.sent.add(keys.due(lead, a as { id: string; dueAt: number }));
    }
    return w;
  }

  test("weekdays at the digest time: due today, tomorrow, rest of week, overdue by course (oldest first) with the total", () => {
    const w = week();
    expect(w.at(ny(2026, 12, 10, 15, 29)).pass()).toEqual([]);
    const sent = w.at(ny(2026, 12, 10, 15, 30)).pass();
    expect(sent.map((m) => m.kind)).toEqual(["digest"]);
    expect(sent[0]!.text).toBe(
      [
        "🎓 SCHOOL",
        "Daily digest",
        "",
        "Due today (1)",
        "• Chemistry: Lab Report — today 11:59 PM",
        "  https://classroom.google.com/c/c1/a/today/details",
        "",
        "Due tomorrow (1)",
        "• English 10: Vocab Quiz — tomorrow 8:00 AM",
        "  https://classroom.google.com/c/c1/a/tomorrow/details",
        "",
        "Rest of this week (1)",
        "• English 10: Reading Log — Sun, Dec 13, 11:59 PM",
        "  https://classroom.google.com/c/c1/a/sunday/details",
        "",
        "Overdue (3)",
        "Algebra II (2)",
        "• Oldest Algebra — was due Fri, Nov 20, 11:59 PM",
        "  https://classroom.google.com/c/c1/a/old1/details",
        "• Newer Algebra — was due Tue, Dec 1, 11:59 PM",
        "  https://classroom.google.com/c/c1/a/old2/details",
        "English 10 (1)",
        "• Old English — was due Wed, Nov 25, 11:59 PM",
        "  https://classroom.google.com/c/c1/a/old3/details",
      ].join("\n"),
    );
  });

  test("once per day; a catch-up later the same day when the daemon was down at digest time", () => {
    const w = week();
    const late = w.at(ny(2026, 12, 10, 19, 45)).pass(); // daemon came back in the evening
    expect(late.map((m) => m.kind)).toEqual(["digest"]);
    expect(w.at(ny(2026, 12, 10, 19, 46)).pass()).toEqual([]);
    expect(w.at(ny(2026, 12, 10, 22, 0)).pass()).toEqual([]);
    // Missed entirely (down until after midnight): no digest for yesterday at 9 AM.
    const w2 = week();
    expect(w2.at(ny(2026, 12, 11, 9, 0)).pass().filter((m) => m.kind === "digest")).toEqual([]);
    expect(w2.at(ny(2026, 12, 11, 15, 30)).pass().map((m) => m.kind)).toContain("digest");
  });

  test("no digest at the weekend", () => {
    const w = week();
    w.sent.add(keys.overdue({ id: "today", dueAt: ny(2026, 12, 10, 23, 59) }));
    expect(localWeekday(ny(2026, 12, 12, 16, 0), TZ)).toBe(6);
    expect(digestDue({ now: ny(2026, 12, 12, 16, 0), tz: TZ, digestTime: "15:30", sent: new Set() })).toBe(false);
    expect(digestDue({ now: ny(2026, 12, 13, 16, 0), tz: TZ, digestTime: "15:30", sent: new Set() })).toBe(false);
    expect(digestDue({ now: ny(2026, 12, 14, 16, 0), tz: TZ, digestTime: "15:30", sent: new Set() })).toBe(true);
  });

  test("skipped (and recorded) when there is nothing to say", () => {
    const w = new World();
    w.items.push(assignment("later", ny(2026, 12, 21, 23, 59)));
    w.items.push(assignment("done", ny(2026, 12, 9, 23, 59), { status: "done" }));
    expect(w.at(ny(2026, 12, 10, 15, 30)).pass()).toEqual([]);
    expect(w.sent.has(keys.digest("2026-12-10"))).toBe(true);
  });

  test("the digest time is a setting", () => {
    const w = week();
    w.digestTime = "07:45";
    expect(w.at(ny(2026, 12, 10, 7, 44)).pass()).toEqual([]);
    expect(w.at(ny(2026, 12, 10, 7, 45)).pass().map((m) => m.kind)).toEqual(["digest"]);
  });

  test("nudges that fire in the digest pass are folded into it", () => {
    const w = new World();
    const due = ny(2026, 12, 11, 15, 0); // 23.5 h after the digest
    w.items.push(assignment("fold", due, { title: "Folded" }));
    const sent = w.at(ny(2026, 12, 10, 15, 30)).pass();
    expect(sent.map((m) => m.kind)).toEqual(["digest"]);
    expect(sent[0]!.text).toContain("Folded");
    expect(w.sent.has(keys.due(24, { id: "fold", dueAt: due }))).toBe(true);
    expect(w.at(ny(2026, 12, 10, 15, 31)).pass()).toEqual([]);
  });

  test("PowerSchool grade changes since the last digest are listed", () => {
    const w = new World();
    w.powerschool = { synced: true, seeded: true, courses: 6, trouble: null };
    w.lastDigestAt = ny(2026, 12, 9, 15, 30);
    w.gradeChanges.push(
      { id: 7, courseName: "Algebra II", term: "Q2", oldLetter: "C+", oldPercent: 78, newLetter: "B-", newPercent: 81.5, at: ny(2026, 12, 10, 9, 0) },
      { id: 6, courseName: "English 10", term: "Q2", oldLetter: "B", oldPercent: 85, newLetter: "B+", newPercent: 88, at: ny(2026, 12, 8, 9, 0) }, // before the last digest
    );
    w.sent.add(keys.grade(7));
    w.sent.add(keys.grade(6));
    const sent = w.at(ny(2026, 12, 10, 15, 30)).pass();
    expect(sent.map((m) => m.kind)).toEqual(["digest"]);
    expect(sent[0]!.text).toBe(["🎓 SCHOOL", "Daily digest", "", "Grades since the last digest", "• Algebra II Q2: C+ 78% -> B- 81.5%"].join("\n"));
  });
});

describe("grade changes", () => {
  function graded(): World {
    const w = new World();
    w.classroom = { synced: false, seeded: false, courses: 0, trouble: null };
    w.powerschool = { synced: true, seeded: true, courses: 6, trouble: null };
    return w;
  }

  test("one short message, old -> new, never repeated", () => {
    const w = graded();
    w.gradeChanges.push({ id: 11, courseName: "English 10 Honors", term: "Q2", oldLetter: "B+", oldPercent: 88, newLetter: "A-", newPercent: 91, at: w.now - 5 * MIN });
    const sent = w.pass();
    expect(sent).toEqual([{ kind: "grade", text: "🎓 SCHOOL\nGrade update\n• English 10 Honors Q2: B+ 88% -> A- 91%" }]);
    expect(w.at(w.now + HOUR_MS).pass()).toEqual([]);
  });

  test("a new score posting is announced with the score", () => {
    const w = graded();
    w.newScores.push({ id: "ps_1", courseName: "Algebra II", title: "Unit 5 Quiz", scoreText: "7.5/10", percent: 75, letter: "C", postedAt: w.now - MIN });
    const sent = w.pass();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toBe("🎓 SCHOOL\nGrade update\n• New score in Algebra II: Unit 5 Quiz 7.5/10 (75% C)");
    expect(w.pass()).toEqual([]);
  });

  test("a first grade in a term reads as new; several changes share one message", () => {
    const w = graded();
    w.gradeChanges.push(
      { id: 1, courseName: "Chemistry", term: "Q2", oldLetter: null, oldPercent: null, newLetter: "B+", newPercent: 87, at: w.now },
      { id: 2, courseName: "Algebra II", term: "Q2", oldLetter: "C+", oldPercent: 78, newLetter: "C", newPercent: 74, at: w.now },
    );
    const sent = w.pass();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("• Chemistry Q2: new -> B+ 87%");
    expect(sent[0]!.text).toContain("• Algebra II Q2: C+ 78% -> C 74%");
  });

  test("changes too old to be news are recorded without a message", () => {
    const w = graded();
    w.gradeChanges.push({ id: 3, courseName: "Chemistry", term: "Q1", oldLetter: "B", oldPercent: 85, newLetter: "B+", newPercent: 87, at: w.now - GRADE_NOTE_MAX_AGE_MS - HOUR_MS });
    expect(w.pass()).toEqual([]);
    expect(w.sent.has(keys.grade(3))).toBe(true);
  });
});

describe("connection trouble", () => {
  test("one notice per episode, repeated only when the state changes", () => {
    const w = new World();
    w.classroom.trouble = { code: "needs_signin", since: THU_10AM, message: "Google no longer accepts the saved sign-in for the school account." };
    const first = w.pass();
    expect(first).toHaveLength(1);
    expect(first[0]!.kind).toBe("trouble");
    expect(first[0]!.text).toBe("🎓 SCHOOL\nGoogle Classroom needs you\nGoogle no longer accepts the saved sign-in for the school account.\nReminders from it are paused until this is fixed.");
    for (let i = 1; i <= 5; i++) expect(w.at(THU_10AM + i * 30 * MIN).pass()).toEqual([]);

    // Fixed, then broken again later: a new episode, a new notice.
    w.classroom.trouble = null;
    expect(w.at(THU_10AM + 4 * HOUR_MS).pass()).toEqual([]);
    w.classroom.trouble = { code: "needs_signin", since: THU_10AM + 8 * DAY_MS, message: "Expired again." };
    expect(w.at(THU_10AM + 8 * DAY_MS).pass().map((m) => m.kind)).toContain("trouble");
  });

  test("PowerSchool session expiry is announced the same way", () => {
    const w = new World();
    w.powerschool = { synced: true, seeded: true, courses: 6, trouble: { code: "needs_signin", since: THU_10AM, message: "PowerSchool session expired. Open the School page and press Sign in to PowerSchool again." } };
    const sent = w.pass();
    expect(sent.map((m) => m.text.split("\n")[1])).toEqual(["PowerSchool needs you"]);
    expect(w.pass()).toEqual([]);
  });

  test("setup problems before the first successful sync are not messaged (the page shows them)", () => {
    const w = new World();
    w.classroom = { synced: false, seeded: false, courses: 0, trouble: { code: "api_disabled", since: THU_10AM, message: "Enable the Google Classroom API…" } };
    expect(w.pass()).toEqual([]);
  });
});

describe("message shape", () => {
  test("every message starts with the tag line and contains no markdown", () => {
    const w = new World();
    w.items.push(assignment("md", THU_10AM + HOUR_MS, { title: "**Bold** _plan_ `code` ~x~", courseName: "World *History*" }));
    const sent = w.pass();
    expect(sent[0]!.text.startsWith("🎓 SCHOOL\n")).toBe(true);
    expect(sent[0]!.text).toContain("World History: Bold plan code x");
    expect(/[*_`~]/.test(sent[0]!.text.replace(/https?:\S+/g, ""))).toBe(false);
  });

  test("the tag is a setting", () => {
    const w = new World();
    w.items.push(assignment("t", THU_10AM + HOUR_MS));
    const plan = planReminders({ ...w.state(), tag: "📚 HOMEWORK" });
    expect(plan.messages[0]!.text.split("\n")[0]).toBe("📚 HOMEWORK");
  });

  test("long lists are capped with a pointer to the School page", () => {
    const w = new World();
    for (let i = 0; i < 20; i++) w.items.push(assignment(`n${i}`, THU_10AM + HOUR_MS + i * MIN));
    const sent = w.pass();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text.split("\n")[1]).toBe("Due soon (20)");
    expect(sent[0]!.text).toContain("…and 8 more on the School page.");
    // All twenty are recorded, so the hidden eight are not announced later.
    expect(w.at(THU_10AM + MIN).pass()).toEqual([]);
  });
});
