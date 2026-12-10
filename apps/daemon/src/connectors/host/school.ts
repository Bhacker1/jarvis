// Host connector: School (docs/SCHOOL.md). Read-only views over what the school
// poller stored (Google Classroom coursework, PowerSchool grades) plus a manual
// sync and the PowerSchool sign-in window. The tools never call a model and
// never touch a password: everything goes through apps/daemon/src/school.
import { z } from "zod/v4";
import type { SchoolSourceStatus, SchoolStatus } from "@jarvis/shared";
import type { Connector, ConnectorStatus, Tool } from "@jarvis/core";
import { getSchoolService } from "../../school";
import { assignmentsText, gradesText, overviewText, statusText } from "../../school/format";
import { defineTool, parseWhen, textResult } from "./_util";

export const SCHOOL_REQ = { classroom: "school.classroom", powerschool: "school.powerschool" } as const;

const requirements: Connector["requirements"] = [
  {
    key: SCHOOL_REQ.classroom,
    label: "Google Classroom (browser sign-in or school Google account)",
    kind: "permission",
    optional: true,
    help: "Open School and press Sign in with browser on the Google Classroom card: a Chrome window opens on the Mac and the owner signs in there (JARVIS never sees the password), then JARVIS reads the To-do pages. Alternatively, if the school allows third-party apps: enable the Google Classroom API in Google Cloud project 1053867905518, add the school account as a test user on the OAuth consent screen, choose the Classroom API mode and press Connect Google Classroom.",
  },
  {
    key: SCHOOL_REQ.powerschool,
    label: "PowerSchool sign-in",
    kind: "permission",
    optional: true,
    help: "Open School and press Sign in to PowerSchool. A Chrome window opens on the Mac; sign in there with the school account. JARVIS never asks for or stores the password.",
  },
];

/** "Google Classroom: connected (me@school.org)" or "PowerSchool: <what is wrong>. Steps: 1. … 2. …". */
function sourceLine(s: SchoolSourceStatus): string {
  if (s.state === "ready") return `${s.label}: connected${s.account ? ` (${s.account})` : ""}`;
  const steps = s.missing.length ? ` Steps: ${s.missing.map((m, i) => `${i + 1}. ${m}`).join(" ")}` : "";
  return `${s.label}: ${s.detail}${steps}`;
}

/** Ready when at least one source can sync; otherwise needs_setup with the exact remaining steps. Pure. */
export function schoolConnectorStatusOf(st: SchoolStatus): ConnectorStatus {
  const sources = [st.classroom, st.powerschool];
  const missing = [st.classroom.state === "ready" ? null : SCHOOL_REQ.classroom, st.powerschool.state === "ready" ? null : SCHOOL_REQ.powerschool].filter((k): k is (typeof SCHOOL_REQ)[keyof typeof SCHOOL_REQ] => k !== null);
  const detail = sources.map(sourceLine).join(" | ");
  if (missing.length < sources.length) return { state: "ready", detail, ...(missing.length ? { missing } : {}) };
  if (sources.every((s) => s.state === "unavailable")) return { state: "unavailable", detail };
  return { state: "needs_setup", detail, missing };
}

export async function schoolConnectorStatus(): Promise<ConnectorStatus> {
  try {
    return schoolConnectorStatusOf(await getSchoolService().status());
  } catch (e) {
    return { state: "error", detail: e instanceof Error ? e.message : String(e) };
  }
}

/** A tool date: ISO date/time or epoch ms → epoch ms; throws on garbage so the model gets a clear error. */
function when(v: string | undefined, name: string): number | undefined {
  if (v === undefined || v.trim() === "") return undefined;
  const t = parseWhen(v);
  if (t === null) throw new Error(`${name} must be an ISO date or date-time (e.g. 2026-12-14 or 2026-12-14T15:00:00-05:00)`);
  return t;
}

export function schoolTools(): Tool[] {
  return [
    defineTool({
      name: "school_overview",
      description:
        "The owner's school picture in one call: connection status, what is due today / tomorrow / this week, overdue work grouped by course (oldest first) with Classroom links, and current grades. Start here for any school question.",
      inputSchema: z.object({}),
      risk: "read",
      async run() {
        const o = await getSchoolService().overview();
        const c = o.status.counts;
        return textResult(overviewText(o), `${c.todo} to do, ${c.overdue} overdue`);
      },
    }),
    defineTool({
      name: "school_assignments",
      description:
        "List school assignments with filters. status: open (todo + overdue, default) | todo | overdue | done | all. course: a course id or part of its name. Due window: due_within_hours, or due_after / due_before (ISO). source: classroom (default; the to-do list) or powerschool (gradebook score rows). Each line has course, title, due time in the owner's timezone and the Classroom link.",
      inputSchema: z.object({
        status: z.enum(["open", "todo", "overdue", "done", "all"]).default("open"),
        course: z.string().max(120).optional().describe("Course id or part of the course name."),
        due_within_hours: z.number().positive().max(24 * 60).optional().describe("Only work due within this many hours from now."),
        due_after: z.string().max(40).optional().describe("ISO date or date-time."),
        due_before: z.string().max(40).optional().describe("ISO date or date-time."),
        source: z.enum(["classroom", "powerschool"]).default("classroom"),
        limit: z.number().int().min(1).max(100).default(30),
      }),
      risk: "read",
      async run(_ctx, input) {
        const svc = getSchoolService();
        const list = svc.assignments({
          status: input.status,
          course: input.course,
          source: input.source,
          dueWithinHours: input.due_within_hours,
          dueAfter: when(input.due_after, "due_after"),
          dueBefore: when(input.due_before, "due_before"),
          limit: input.limit,
        });
        const st = await svc.status();
        const text = assignmentsText(list, Date.now(), st.timezone);
        // An empty answer from a source that never synced is "not connected", not "nothing to do".
        const src = input.source === "classroom" ? st.classroom : st.powerschool;
        if (!list.total && src.lastSuccessAt === null) return textResult(`${src.label} has not synced yet. ${sourceLine(src)}`, "not connected");
        return textResult(text, `${list.total} assignment${list.total === 1 ? "" : "s"}`);
      },
    }),
    defineTool({
      name: "school_grades",
      description:
        "Grades per class: official PowerSchool term grades (letter + percent per term, current term marked), recent scores with missing / late flags, and recent grade changes. Falls back to grades returned in Google Classroom when PowerSchool is not connected, and says so.",
      inputSchema: z.object({}),
      risk: "read",
      async run() {
        const svc = getSchoolService();
        const g = svc.grades();
        const st = await svc.status();
        return textResult(gradesText(g, Date.now(), st.timezone), g.source === "none" ? "no grades yet" : `${g.classes.length} classes (${g.source})`);
      },
    }),
    defineTool({
      name: "school_sync",
      description:
        "Fetch Google Classroom and/or PowerSchool right now (the background sync already runs every 30 minutes for Classroom through the API, and at most every 2 hours between 06:00 and 22:00 for PowerSchool and for Classroom read through the browser). Use when the owner says something just changed. Returns what each source did and the new counts.",
      inputSchema: z.object({ source: z.enum(["all", "classroom", "powerschool"]).default("all") }),
      risk: "write",
      async run(_ctx, input) {
        const r = await getSchoolService().sync(input.source);
        const c = r.status.counts;
        const text = [`Google Classroom: ${r.classroom}`, `PowerSchool: ${r.powerschool}`, `Now: ${c.todo} to do (${c.dueSoon} due within 24 h), ${c.overdue} overdue.`].join("\n");
        return { ...textResult(text, r.ok ? "synced" : "sync had errors"), ...(r.ok ? {} : { isError: true }) };
      },
    }),
    defineTool({
      name: "school_classroom_signin",
      description:
        "Open Google Classroom in a VISIBLE Chrome window on the owner's Mac so they can sign in with their school Google account (their school's sign-in page, any Google check answered by them). Afterwards JARVIS reads their Classroom To-do pages (read-only) instead of using the Classroom API, which their school may block. Only call this when the owner asks to sign in or connect Google Classroom and is at the Mac. Returns immediately. JARVIS never types or stores the password.",
      inputSchema: z.object({}),
      risk: "write",
      async run() {
        const r = await getSchoolService().classroomBrowserSignin();
        return { ...textResult(r.message, r.started ? "sign-in window opened" : "sign-in not started"), ...(r.started ? {} : { isError: true }) };
      },
    }),
    defineTool({
      name: "school_powerschool_signin",
      description:
        "Open the PowerSchool portal in a VISIBLE Chrome window on the owner's Mac so they can sign in with their school account (single sign-on). Only call this when the owner asks to sign in or connect PowerSchool and is at the Mac. Returns immediately; the owner finishes in the window and grades sync afterwards. JARVIS never types or stores the password.",
      inputSchema: z.object({}),
      risk: "write",
      async run() {
        const r = await getSchoolService().powerschoolSignin();
        return { ...textResult(r.message, r.started ? "sign-in window opened" : "sign-in not started"), ...(r.started ? {} : { isError: true }) };
      },
    }),
  ];
}

export const schoolConnector: Connector = {
  id: "school",
  name: "School",
  category: "productivity",
  icon: "graduation-cap",
  description: "The owner's school work: Google Classroom assignments (to do, due soon, overdue, with links) and official PowerSchool grades, kept fresh by a background sync with Telegram reminders.",
  requirements,
  guidance:
    "School data is synced in the background; read it with school_overview first (status, to-do, overdue, grades in one call), then school_assignments for a filtered list or school_grades for grade detail. Google Classroom is the source for what has to be done; PowerSchool is the source for official grades (Classroom points are not term grades, so say which one a number comes from). Quote due times as given (they are already in the owner's timezone) and include the Classroom link when pointing at an assignment. Reminders (due soon, overdue, daily digest, grade changes) are sent automatically, so do not repeat them unprompted. If a source says it needs setup or sign-in, relay its exact steps. school_classroom_signin and school_powerschool_signin open a window on the Mac: use them only when the owner asks, and never ask for their PowerSchool or Google password.",
  status: () => schoolConnectorStatus(),
  tools: () => schoolTools(),
  async selfTest() {
    const t0 = Date.now();
    try {
      const st = await getSchoolService().status();
      const ok = st.classroom.state === "ready" || st.powerschool.state === "ready";
      return { ok, detail: statusText(st, Date.now()).replace(/\n/g, " | "), durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e), durationMs: Date.now() - t0 };
    }
  },
};
