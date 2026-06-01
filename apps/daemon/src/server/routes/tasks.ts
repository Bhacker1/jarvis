import { Hono } from "hono";
import * as repo from "../../db/repo";
import { now } from "../../util/ids";

const r = new Hono();

r.get("/", (c) => c.json(repo.listTasks()));

r.post("/", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body?.title) return c.json({ error: "title required" }, 400);
  return c.json(
    repo.createTask({
      title: body.title,
      notes: body.notes ?? null,
      dueAt: body.dueAt ?? null,
      priority: body.priority ?? null,
      source: body.source ?? null,
    }),
    201,
  );
});

r.patch("/:id", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const patch: Record<string, unknown> = {};
  if (typeof body.title === "string") patch.title = body.title;
  if (typeof body.notes === "string") patch.notes = body.notes;
  if (typeof body.priority === "number") patch.priority = body.priority;
  if (typeof body.dueAt === "number") patch.dueAt = body.dueAt;
  if (typeof body.status === "string") {
    patch.status = body.status;
    patch.completedAt = body.status === "done" ? now() : null;
  }
  if (!repo.getTask(c.req.param("id"))) return c.json({ error: "not found" }, 404);
  repo.updateTask(c.req.param("id"), patch);
  return c.json(repo.getTask(c.req.param("id")));
});

r.delete("/:id", (c) => {
  if (!repo.getTask(c.req.param("id"))) return c.json({ error: "not found" }, 404);
  repo.deleteTask(c.req.param("id"));
  return c.json({ ok: true });
});

export default r;
