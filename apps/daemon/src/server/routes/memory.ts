// `/api/memory` (MK2-API). List/search, CRUD, pin, profile read/write/regenerate,
// stats. Bodies are validated with the @jarvis/shared zod contracts.
import { Hono } from "hono";
import { z } from "zod";
import {
  CreateMemoryRequest,
  MemoryKind,
  PinMemoryRequest,
  UpdateMemoryProfileRequest,
  UpdateMemoryRequest,
  MEMORY_KINDS,
  type MemoryStats,
} from "@jarvis/shared";
import { sqlite } from "../../db/client";
import * as mk2 from "../../db/repo-mk2";
import {
  buildMemoryContext,
  bumpNewSinceProfile,
  getLastExtractedAt,
  getNewSinceProfile,
  getProfile,
  getProfileUpdatedAt,
  MemoryProviderUnavailableError,
  regenerateProfile,
  setProfileManually,
} from "../../memory";
import { warn } from "../../util/log";

const r = new Hono();

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const boolish = z
  .union([z.literal("1"), z.literal("0"), z.literal("true"), z.literal("false"), z.literal("yes"), z.literal("no")])
  .transform((v) => v === "1" || v === "true" || v === "yes");

const ListQuery = z.object({
  q: z.string().max(500).optional(),
  kind: MemoryKind.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
  includeArchived: boolish.optional(),
  pinned: boolish.optional(),
});

function issues(error: z.ZodError) {
  return error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

async function readJsonObject(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown> | null> {
  const raw = await c.req.json().catch(() => null);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function cleanQuery(q: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== "") out[k] = v;
  return out;
}

// ---------------------------------------------------------------------------
// profile + stats (registered before /:id so the literals win)
// ---------------------------------------------------------------------------

r.get("/profile", (c) => c.json(getProfile()));

r.put("/profile", async (c) => {
  const body = await readJsonObject(c);
  if (!body) return c.json({ error: "body must be a JSON object" }, 400);
  const parsed = UpdateMemoryProfileRequest.safeParse(body);
  if (!parsed.success) return c.json({ error: "invalid profile", issues: issues(parsed.error) }, 400);
  const text = parsed.data.summary ?? parsed.data.profile ?? "";
  return c.json(setProfileManually(text));
});

r.post("/profile/regenerate", async (c) => {
  try {
    return c.json(await regenerateProfile({ reason: "manual", force: true }));
  } catch (e) {
    if (e instanceof MemoryProviderUnavailableError) return c.json({ error: e.message }, 503);
    const message = (e as Error)?.message ?? String(e);
    warn("memory profile regeneration failed:", message);
    return c.json({ error: `profile regeneration failed: ${message}` }, 502);
  }
});

/** What the agent would see for `q` (profile + pinned + hybrid hits + knowledge snippets); never marks memories used. */
r.get("/context", async (c) => {
  const q = (c.req.query("q") ?? "").slice(0, 500);
  const ctx = await buildMemoryContext(q, { touch: false });
  const chars = ctx.profileSummary.length + ctx.memories.reduce((n, m) => n + m.subject.length + m.content.length + 4, 0);
  return c.json({ ...ctx, chars });
});

r.get("/stats", (c) => {
  const byKind: Record<string, number> = {};
  for (const k of MEMORY_KINDS) byKind[k] = 0;
  const rows = sqlite
    .query<{ kind: string; c: number }, []>("SELECT kind, count(*) AS c FROM memories WHERE archived = 0 GROUP BY kind")
    .all();
  for (const row of rows) byKind[row.kind] = Number(row.c);
  const total = mk2.countMemories();
  const archived = mk2.countMemories({ includeArchived: true }) - total;
  const pinned = mk2.listMemories({ pinned: true, limit: 10_000 }).length;
  const stats: MemoryStats = {
    total,
    byKind,
    pinned,
    lastExtractedAt: getLastExtractedAt(),
    archived,
    profileUpdatedAt: getProfileUpdatedAt(),
    newSinceProfile: getNewSinceProfile(),
  };
  return c.json(stats);
});

// ---------------------------------------------------------------------------
// list / search / create
// ---------------------------------------------------------------------------

r.get("/", (c) => {
  const parsed = ListQuery.safeParse(cleanQuery(c.req.query()));
  if (!parsed.success) return c.json({ error: "invalid query", issues: issues(parsed.error) }, 400);
  const q = parsed.data;
  const limit = q.limit ?? 100;
  if (q.q && q.q.trim()) {
    const hits = mk2.searchMemories(q.q, { limit, kinds: q.kind ? [q.kind] : undefined, includeArchived: q.includeArchived });
    const rows = hits.map((h) => h.memory).filter((m) => q.pinned === undefined || m.pinned === q.pinned);
    return c.json(rows);
  }
  return c.json(mk2.listMemories({ kind: q.kind, limit, offset: q.offset, includeArchived: q.includeArchived, pinned: q.pinned }));
});

r.post("/", async (c) => {
  const body = await readJsonObject(c);
  if (!body) return c.json({ error: "body must be a JSON object" }, 400);
  const parsed = CreateMemoryRequest.safeParse(body);
  if (!parsed.success) return c.json({ error: "invalid memory", issues: issues(parsed.error) }, 400);
  const d = parsed.data;
  const memory = mk2.insertMemory({
    kind: d.kind,
    subject: d.subject,
    content: d.content,
    confidence: d.confidence ?? 0.9,
    source: d.source ?? "user",
    sourceRef: d.sourceRef ?? null,
    pinned: d.pinned ?? false,
  });
  bumpNewSinceProfile(1);
  return c.json(memory, 201);
});

// ---------------------------------------------------------------------------
// single memory
// ---------------------------------------------------------------------------

r.get("/:id", (c) => {
  const m = mk2.getMemory(c.req.param("id"));
  return m ? c.json(m) : c.json({ error: "memory not found" }, 404);
});

r.patch("/:id", async (c) => {
  const id = c.req.param("id");
  if (!mk2.getMemory(id)) return c.json({ error: "memory not found" }, 404);
  const body = await readJsonObject(c);
  if (!body) return c.json({ error: "body must be a JSON object" }, 400);
  const parsed = UpdateMemoryRequest.safeParse(body);
  if (!parsed.success) return c.json({ error: "invalid patch", issues: issues(parsed.error) }, 400);
  if (Object.keys(parsed.data).length === 0) return c.json({ error: "empty patch" }, 400);
  const updated = mk2.updateMemory(id, parsed.data);
  return updated ? c.json(updated) : c.json({ error: "memory not found" }, 404);
});

r.delete("/:id", (c) => {
  const id = c.req.param("id");
  if (!mk2.getMemory(id)) return c.json({ error: "memory not found" }, 404);
  mk2.deleteMemory(id);
  return c.json({ ok: true });
});

r.post("/:id/pin", async (c) => {
  const id = c.req.param("id");
  if (!mk2.getMemory(id)) return c.json({ error: "memory not found" }, 404);
  const body = await readJsonObject(c);
  if (!body) return c.json({ error: "body must be a JSON object" }, 400);
  const parsed = PinMemoryRequest.safeParse(body);
  if (!parsed.success) return c.json({ error: "invalid body", issues: issues(parsed.error) }, 400);
  const updated = mk2.pinMemory(id, parsed.data.pinned);
  return updated ? c.json(updated) : c.json({ error: "memory not found" }, 404);
});

export default r;
