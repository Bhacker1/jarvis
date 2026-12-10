// Fakes for tests that drive a SchoolService: fake providers, a fake clock, an
// injected sender (nothing ever reaches a real channel) and a settings map.
// The store underneath is the real one on the in-memory database (./_db).
import "./_db";
import type { SigninOutcome } from "../powerschool";
import { type PowerSchoolLike, SchoolService } from "../service";
import { schoolSettings } from "../settings";
import { DAY_MS, zonedEpoch } from "../time";
import type { NormalizedAssignment, ProviderStatus, SchoolProvider, SchoolSyncData } from "../types";

export const TZ = "America/New_York";
export const MIN = 60_000;
export const ny = (y: number, m: number, d: number, h = 0, min = 0) => zonedEpoch(y, m, d, h, min, TZ);
/** Thursday 10 December 2026, 10:00 in New York. */
export const T0 = ny(2026, 12, 10, 10, 0);

export const READY: ProviderStatus = { state: "ready", detail: "Connected.", missing: [], account: "student@school.example" };
export const NOT_CONNECTED: ProviderStatus = { state: "needs_setup", detail: "School Google account not connected.", missing: ["Enable the Classroom API.", "Connect Google Classroom."], account: null };

export class FakeProvider implements SchoolProvider {
  calls = 0;
  state: ProviderStatus = READY;
  result: SchoolSyncData | Error = { courses: [], assignments: [], grades: [], complete: [], warnings: [] };
  /** When set, sync() waits for it (to hold a run open). */
  gate: Promise<void> | null = null;
  constructor(
    readonly id: "classroom" | "powerschool",
    readonly label: string,
  ) {}
  status(): ProviderStatus {
    return this.state;
  }
  async sync(): Promise<SchoolSyncData> {
    this.calls++;
    if (this.gate) await this.gate;
    if (this.result instanceof Error) throw this.result;
    return this.result;
  }
}

export class FakePortal extends FakeProvider implements PowerSchoolLike {
  signinInProgress = false;
  signins = 0;
  outcome: SigninOutcome = { ok: true, message: "Signed in to PowerSchool; 6 classes found." };
  async signIn(): Promise<SigninOutcome> {
    this.signins++;
    this.signinInProgress = true;
    await Promise.resolve();
    this.signinInProgress = false;
    return this.outcome;
  }
}

export function work(id: string, dueAt: number | null, over: Partial<NormalizedAssignment> = {}): NormalizedAssignment {
  return {
    id,
    courseId: "c1",
    courseName: "Algebra II",
    title: `Work ${id}`,
    description: null,
    dueAt,
    link: `https://classroom.google.com/c/c1/a/${id}/details`,
    maxPoints: 10,
    workType: "ASSIGNMENT",
    submissionState: "NEW",
    late: false,
    missing: false,
    assignedGrade: null,
    draftGrade: null,
    category: null,
    scoreText: null,
    percent: null,
    letter: null,
    term: null,
    updatedAt: null,
    ...over,
  };
}

export const classroomData = (assignments: NormalizedAssignment[]): SchoolSyncData => {
  const courses = [...new Map(assignments.map((a) => [a.courseId, { id: a.courseId, name: a.courseName }])).values()];
  return { courses, assignments, grades: [], complete: courses.map((c) => ({ courseId: c.id })), warnings: [] };
};

/** The owner's situation: 16 overdue across three courses, plus a few things to do. */
export function backlog(now: number): NormalizedAssignment[] {
  const out: NormalizedAssignment[] = [];
  for (let i = 0; i < 16; i++) {
    const n = i % 3;
    out.push(work(`late${i}`, now - (i + 1) * DAY_MS, { courseId: `c${n}`, courseName: ["Algebra II", "English 10", "Chemistry"][n]! }));
  }
  out.push(work("next", now + 3 * DAY_MS, { title: "Unit 5 Test" }));
  out.push(work("nodue", null));
  out.push(work("done", now - DAY_MS, { submissionState: "TURNED_IN" }));
  return out;
}

/** `classroomWeb`: a real browser-mode provider to hand the service instead of the fake. */
export function harness(opts: { classroomWeb?: PowerSchoolLike } = {}) {
  const clock = { now: T0 };
  // The API mode is pinned so tests about the Classroom API do not depend on the automatic choice.
  const settings = new Map<string, unknown>([
    ["timezone", TZ],
    ["school.classroom.mode", "api"],
  ]);
  const classroom = new FakeProvider("classroom", "Google Classroom");
  /** Classroom in browser mode (most tests pin the API mode below). */
  const classroomWeb = new FakePortal("classroom", "Google Classroom");
  classroomWeb.state = { state: "needs_setup", detail: "Not signed in to Google Classroom in JARVIS's browser yet.", missing: ["Sign in with browser."], account: null };
  classroomWeb.outcome = { ok: true, message: "Signed in to Google Classroom; 7 assignments on the Assigned list." };
  const powerschool = new FakePortal("powerschool", "PowerSchool");
  classroom.state = NOT_CONNECTED;
  powerschool.state = { state: "needs_setup", detail: "Not signed in to PowerSchool yet.", missing: ["Sign in to PowerSchool."], account: "https://oldsaybrookschools.powerschool.com" };
  const outbox: { channel: string; text: string }[] = [];
  const events: string[] = [];
  const auth = { configured: true, exchanged: [] as string[], disconnected: 0, exchangeError: null as Error | null };
  const net = { failSend: null as string | null, channelReady: true };
  const service = new SchoolService({
    now: () => clock.now,
    classroom,
    classroomWeb: opts.classroomWeb ?? classroomWeb,
    powerschool,
    settings: () => schoolSettings(<T>(key: string, fallback: T): T => (settings.has(key) && settings.get(key) !== null ? (settings.get(key) as T) : fallback)),
    setSetting: (key, value) => void settings.set(key, value),
    send: async (channel, text) => {
      if (net.failSend) throw new Error(net.failSend);
      outbox.push({ channel, text });
    },
    channelStatus: async () => (net.channelReady ? { ready: true, detail: null } : { ready: false, detail: "No Telegram chat is paired yet." }),
    broadcast: (reason) => void events.push(reason),
    log: () => {},
    classroomAuth: {
      configured: () => auth.configured,
      exchangeCode: async (code) => {
        if (auth.exchangeError) throw auth.exchangeError;
        auth.exchanged.push(code);
        classroom.state = READY;
      },
      disconnect: () => {
        auth.disconnected++;
        classroom.state = NOT_CONNECTED;
      },
      describeError: (e) => `translated: ${(e as Error).message}`,
      describeConsentError: (error, description) => `consent: ${error}${description ? ` (${description})` : ""}`,
    },
  });
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  return { clock, settings, classroom, classroomWeb, powerschool, outbox, events, auth, net, service, flush };
}

export type Harness = ReturnType<typeof harness>;
