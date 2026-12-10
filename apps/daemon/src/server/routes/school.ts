// `/api/school` — the School module (docs/SCHOOL.md, docs/MK2-API.md "School"):
// status, overview, assignments, grades, manual sync, the two connections and
// the reminder settings. Standard `/api/*` auth (core/ui-auth.ts): the UI cookie
// or X-Jarvis-Internal; protocol-run tokens can only reach the GETs.
import { Hono, type Context } from "hono";
import { SchoolSettingsUpdate, SchoolSource } from "@jarvis/shared";
import { getSchoolService } from "../../school";

const r = new Hono();

const fail = (c: Context, e: unknown, status: 400 | 500 = 500) => c.json({ error: e instanceof Error ? e.message : String(e) }, status);

async function body(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

/** Epoch ms (or seconds) or an ISO date/time → epoch ms; undefined when absent, null when unusable. */
function whenParam(v: string | undefined): number | null | undefined {
  if (v === undefined || v.trim() === "") return undefined;
  if (/^\d{10,13}$/.test(v.trim())) {
    const n = Number(v);
    return n < 1e11 ? n * 1000 : n;
  }
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

r.get("/status", async (c) => {
  try {
    return c.json(await getSchoolService().status());
  } catch (e) {
    return fail(c, e);
  }
});

r.get("/overview", async (c) => {
  try {
    return c.json(await getSchoolService().overview());
  } catch (e) {
    return fail(c, e);
  }
});

const STATUS_FILTERS = new Set(["todo", "overdue", "done", "open", "all"]);

// ?status=todo|overdue|done|open|all (default open) &course=<id or part of the name> &source=classroom|powerschool
// &dueWithinHours=<n> &dueAfter=<ms|ISO> &dueBefore=<ms|ISO> &limit=<1..500, default 100>
r.get("/assignments", (c) => {
  const q = c.req.query();
  if (q.status !== undefined && !STATUS_FILTERS.has(q.status)) return c.json({ error: "status must be one of todo, overdue, done, open, all" }, 400);
  const source = q.source === undefined ? undefined : SchoolSource.safeParse(q.source);
  if (source && !source.success) return c.json({ error: "source must be classroom or powerschool" }, 400);
  const dueAfter = whenParam(q.dueAfter);
  const dueBefore = whenParam(q.dueBefore);
  if (dueAfter === null || dueBefore === null) return c.json({ error: "dueAfter / dueBefore must be epoch milliseconds or an ISO date" }, 400);
  const within = q.dueWithinHours === undefined || q.dueWithinHours === "" ? undefined : Number(q.dueWithinHours);
  if (within !== undefined && !(Number.isFinite(within) && within > 0)) return c.json({ error: "dueWithinHours must be a positive number" }, 400);
  const limit = q.limit === undefined || q.limit === "" ? undefined : Number(q.limit);
  if (limit !== undefined && !(Number.isFinite(limit) && limit >= 1)) return c.json({ error: "limit must be a positive number" }, 400);
  try {
    return c.json(
      getSchoolService().assignments({
        status: q.status,
        course: q.course,
        source: source?.data,
        dueWithinHours: within,
        dueAfter,
        dueBefore,
        limit,
      }),
    );
  } catch (e) {
    return fail(c, e);
  }
});

r.get("/grades", (c) => {
  try {
    return c.json(getSchoolService().grades());
  } catch (e) {
    return fail(c, e);
  }
});

// {source?: "classroom" | "powerschool" | "all"} — runs now (bypasses the poller's throttle) and answers when done.
r.post("/sync", async (c) => {
  const b = (await body(c)) as { source?: unknown } | null;
  const which = b?.source === undefined || b.source === "all" ? "all" : SchoolSource.safeParse(b.source);
  if (which !== "all" && !which.success) return c.json({ error: "source must be classroom, powerschool or all" }, 400);
  try {
    return c.json(await getSchoolService().sync(which === "all" ? "all" : which.data));
  } catch (e) {
    return fail(c, e);
  }
});

// Where to send the browser to connect the school Google account (must be opened on the Mac itself).
r.post("/classroom/connect", (c) => c.json(getSchoolService().classroomConnect()));

// Classroom browser mode: opens a VISIBLE Chrome window at classroom.google.com on the Mac; 202 at once,
// the WS global `school` fires when sign-in finishes.
r.post("/classroom/browser-signin", async (c) => {
  try {
    const res = await getSchoolService().classroomBrowserSignin();
    return c.json(res, res.started ? 202 : 200);
  } catch (e) {
    return fail(c, e);
  }
});

r.post("/classroom/browser-disconnect", async (c) => {
  try {
    return c.json(await getSchoolService().disconnectClassroomBrowser());
  } catch (e) {
    return fail(c, e);
  }
});

r.post("/classroom/disconnect", async (c) => {
  try {
    return c.json(await getSchoolService().disconnectClassroom());
  } catch (e) {
    return fail(c, e);
  }
});

// Opens a VISIBLE Chrome window on the Mac; 202 at once, the WS global `school` fires when sign-in finishes.
r.post("/powerschool/signin", async (c) => {
  try {
    const res = await getSchoolService().powerschoolSignin();
    return c.json(res, res.started ? 202 : 200);
  } catch (e) {
    return fail(c, e);
  }
});

r.post("/powerschool/disconnect", async (c) => {
  try {
    return c.json(await getSchoolService().disconnectPowerschool());
  } catch (e) {
    return fail(c, e);
  }
});

r.put("/settings", async (c) => {
  const parsed = SchoolSettingsUpdate.safeParse(await body(c));
  if (!parsed.success) {
    return c.json({ error: `invalid body: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}` }, 400);
  }
  try {
    return c.json(await getSchoolService().updateSettings(parsed.data));
  } catch (e) {
    return fail(c, e, 400); // an unusable portal address
  }
});

r.post("/reminders/test", async (c) => c.json(await getSchoolService().testReminder()));

export default r;
