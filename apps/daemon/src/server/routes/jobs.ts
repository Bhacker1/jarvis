import { Hono } from "hono";
import { CreateJobRequest, JobInputRequest } from "@jarvis/shared";
import * as repo from "../../db/repo";
import * as orch from "../../orchestrator";
import { withProgress } from "../../orchestrator/progress-tracker";

const r = new Hono();

r.get("/", (c) => c.json(withProgress(repo.listJobs(200))));

r.post("/", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = CreateJobRequest.safeParse(body);
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
  try {
    return c.json(orch.createJob(parsed.data), 201);
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

r.get("/:id", (c) => {
  const job = repo.getJob(c.req.param("id"));
  if (!job) return c.json({ error: "not found" }, 404);
  return c.json({
    job: withProgress([job])[0],
    events: repo.listJobEvents(job.id, 0),
    diffs: repo.listDiffs(job.id),
  });
});

r.get("/:id/events", (c) => {
  const after = Number(c.req.query("after") || 0);
  return c.json(repo.listJobEvents(c.req.param("id"), after));
});

r.get("/:id/diff", (c) => c.json(repo.listDiffs(c.req.param("id"))));

r.post("/:id/input", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = JobInputRequest.safeParse(body);
  if (!parsed.success) return c.json({ error: "text required" }, 400);
  try {
    return c.json(orch.continueJob(c.req.param("id"), parsed.data.text));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

r.post("/:id/cancel", (c) => {
  orch.cancelJob(c.req.param("id"));
  return c.json({ ok: true });
});

r.post("/:id/approve", async (c) => {
  try {
    return c.json(await orch.approveJob(c.req.param("id")));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

r.post("/:id/reject", async (c) => {
  try {
    return c.json(await orch.rejectJob(c.req.param("id")));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

export default r;
