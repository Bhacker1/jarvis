// `/api/knowledge`: stats, sources, ingest, hybrid search, entities, dreams.
import { Hono } from "hono";
import { z } from "zod";
import { isKnowledgeFtsAvailable } from "../../db/client";
import * as mk2 from "../../db/repo-mk2";
import {
  embedderStatus,
  getLastDreamAt,
  hybridSearch,
  IngestBusyError,
  isDreaming,
  isIngestRunning,
  listSources,
  lookupEntity,
  runDream,
  runIngest,
  snippet,
  sourceInfos,
  UnknownSourceError,
  type KnowledgeStats,
} from "../../knowledge";
import { getLastIngest } from "../../knowledge/settings";
import { warn } from "../../util/log";

const r = new Hono();

const boolish = z
  .union([z.literal("1"), z.literal("0"), z.literal("true"), z.literal("false"), z.literal("yes"), z.literal("no")])
  .transform((v) => v === "1" || v === "true" || v === "yes");

const SearchQuery = z.object({
  q: z.string().min(1).max(500),
  sources: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  vector: boolish.optional(),
});

const EntitiesQuery = z.object({
  q: z.string().max(200).optional(),
  kind: z.enum(mk2.ENTITY_KINDS).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

const IngestBody = z.object({
  source: z.string().min(1).max(40).optional(),
  full: z.boolean().optional(),
  cheapOnly: z.boolean().optional(),
});

function issues(error: z.ZodError) {
  return error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

function cleanQuery(q: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== "") out[k] = v;
  return out;
}

async function readJsonObject(c: { req: { json: () => Promise<unknown>; header: (n: string) => string | undefined } }): Promise<Record<string, unknown> | null> {
  const raw = await c.req.json().catch(() => null);
  if (raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

r.get("/", (c) => {
  const perSource = mk2.knowledgeSourceStats();
  const lastIngestAt = listSources()
    .map((s) => getLastIngest(s.id)?.finishedAt ?? null)
    .reduce<number | null>((acc, v) => (v !== null && (acc === null || v > acc) ? v : acc), null);
  const stats: KnowledgeStats = {
    docs: perSource.reduce((n, s) => n + s.docs, 0),
    chunks: perSource.reduce((n, s) => n + s.chunks, 0),
    embedded: perSource.reduce((n, s) => n + s.embedded, 0),
    entities: mk2.countEntities(),
    relations: mk2.countRelations(),
    sources: listSources().length,
    lastIngestAt,
    lastDreamAt: getLastDreamAt(),
    embedder: embedderStatus(),
    fts: isKnowledgeFtsAvailable(),
  };
  return c.json(stats);
});

r.get("/status", (c) => c.json({ embedder: embedderStatus(), fts: isKnowledgeFtsAvailable(), ingesting: isIngestRunning(), dreaming: isDreaming() }));

r.get("/sources", async (c) => c.json(await sourceInfos()));

r.post("/ingest", async (c) => {
  const body = await readJsonObject(c);
  if (!body) return c.json({ error: "body must be a JSON object" }, 400);
  const parsed = IngestBody.safeParse(body);
  if (!parsed.success) return c.json({ error: "invalid body", issues: issues(parsed.error) }, 400);
  try {
    const result = await runIngest({ source: parsed.data.source, incremental: parsed.data.full === undefined ? false : !parsed.data.full, cheapOnly: parsed.data.cheapOnly });
    return c.json(result);
  } catch (e) {
    if (e instanceof IngestBusyError) return c.json({ error: e.message }, 409);
    if (e instanceof UnknownSourceError) return c.json({ error: e.message, sources: listSources().map((s) => s.id) }, 404);
    const message = (e as Error)?.message ?? String(e);
    warn("knowledge ingest failed:", message);
    return c.json({ error: `ingest failed: ${message}` }, 500);
  }
});

r.get("/search", async (c) => {
  const parsed = SearchQuery.safeParse(cleanQuery(c.req.query()));
  if (!parsed.success) return c.json({ error: "invalid query", issues: issues(parsed.error) }, 400);
  const q = parsed.data;
  const sources = q.sources
    ? q.sources
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const hits = await hybridSearch(q.q, { sources, limit: q.limit ?? 10, vector: q.vector });
  return c.json(hits.map((h) => ({ ...h, snippet: snippet(h.text, 300) })));
});

r.get("/entities", (c) => {
  const parsed = EntitiesQuery.safeParse(cleanQuery(c.req.query()));
  if (!parsed.success) return c.json({ error: "invalid query", issues: issues(parsed.error) }, 400);
  return c.json(mk2.listEntities({ q: parsed.data.q, kind: parsed.data.kind, limit: parsed.data.limit ?? 200 }));
});

r.get("/entities/lookup", async (c) => {
  const name = (c.req.query("name") ?? "").trim();
  if (!name) return c.json({ error: "name is required" }, 400);
  const res = await lookupEntity(name);
  return res ? c.json(res) : c.json({ error: "entity not found" }, 404);
});

r.get("/entities/:id", async (c) => {
  const e = mk2.getEntity(c.req.param("id"));
  if (!e) return c.json({ error: "entity not found" }, 404);
  const res = await lookupEntity(e.name);
  return c.json(res ?? { entity: e, relations: [], knowledge: [], memories: [] });
});

r.delete("/entities/:id", (c) => {
  const id = c.req.param("id");
  if (!mk2.getEntity(id)) return c.json({ error: "entity not found" }, 404);
  mk2.deleteEntity(id);
  return c.json({ ok: true });
});

r.get("/dreams", (c) => {
  const limit = Math.min(Math.max(Number(c.req.query("limit") || 30), 1), 200);
  return c.json(mk2.listDreamRuns(limit));
});

r.post("/dream", async (c) => {
  try {
    const run = await runDream({ reason: "manual" });
    return c.json(run);
  } catch (e) {
    const message = (e as Error)?.message ?? String(e);
    warn("knowledge dream failed:", message);
    return c.json({ error: `dream failed: ${message}` }, 500);
  }
});

export default r;
