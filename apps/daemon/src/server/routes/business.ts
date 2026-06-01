import { Hono } from "hono";
import * as repo from "../../db/repo";

const r = new Hono();

// ---- contacts ----
r.get("/contacts", (c) => c.json(repo.listContacts()));

r.post("/contacts", async (c) => {
  const b = await c.req.json().catch(() => null);
  if (!b?.name) return c.json({ error: "name required" }, 400);
  return c.json(
    repo.createContact({
      name: b.name,
      email: b.email,
      phone: b.phone,
      company: b.company,
      notes: b.notes,
      tags: Array.isArray(b.tags) ? b.tags : undefined,
      source: b.source,
    }),
    201,
  );
});

r.patch("/contacts/:id", async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const patch: Record<string, unknown> = {};
  for (const k of ["name", "email", "phone", "company", "notes", "source"]) {
    if (typeof b[k] === "string") patch[k] = b[k];
  }
  if (Array.isArray(b.tags)) patch.tags = b.tags;
  if (!repo.getContact(c.req.param("id"))) return c.json({ error: "not found" }, 404);
  repo.updateContact(c.req.param("id"), patch);
  return c.json(repo.getContact(c.req.param("id")));
});

r.delete("/contacts/:id", (c) => {
  repo.deleteContact(c.req.param("id"));
  return c.json({ ok: true });
});

// ---- deals ----
r.get("/deals", (c) => c.json(repo.listDeals()));

r.post("/deals", async (c) => {
  const b = await c.req.json().catch(() => null);
  if (!b?.title) return c.json({ error: "title required" }, 400);
  return c.json(
    repo.createDeal({
      title: b.title,
      contactId: b.contactId,
      stage: b.stage,
      value: typeof b.value === "number" ? b.value : undefined,
      nextAction: b.nextAction,
      nextActionAt: typeof b.nextActionAt === "number" ? b.nextActionAt : undefined,
    }),
    201,
  );
});

r.patch("/deals/:id", async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const patch: Record<string, unknown> = {};
  for (const k of ["title", "stage", "nextAction", "contactId"]) {
    if (typeof b[k] === "string") patch[k] = b[k];
  }
  if (typeof b.value === "number") patch.value = b.value;
  if (typeof b.nextActionAt === "number") patch.nextActionAt = b.nextActionAt;
  if (!repo.getDeal(c.req.param("id"))) return c.json({ error: "not found" }, 404);
  repo.updateDeal(c.req.param("id"), patch);
  return c.json(repo.getDeal(c.req.param("id")));
});

r.delete("/deals/:id", (c) => {
  repo.deleteDeal(c.req.param("id"));
  return c.json({ ok: true });
});

export default r;
