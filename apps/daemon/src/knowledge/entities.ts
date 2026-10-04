// Entities + relations: after ingest the fast model reads the NEW chunks
// (batched, capped per run) and proposes people / projects / orgs / places /
// things with aliases and typed relations; we upsert with alias merging. The
// pure parts (parse + apply) are exported for tests and run without a model.
import { z } from "zod";
import type { Provider } from "@jarvis/core";
import { hostLog } from "../core/host";
import * as mk2 from "../db/repo-mk2";
import { readyProvider } from "../memory/provider";
import { getFastModel } from "../memory/settings";
import { snippet } from "./chunk";
import { hybridSearch } from "./search";
import { getLastEntityExtractAt, setLastEntityExtractAt } from "./settings";
import type { EntityCandidate, EntityLookupResult, RelationCandidate } from "./types";

const SCOPE = "knowledge:entities";
/** Chunks handed to the model per call. */
export const ENTITY_BATCH_CHUNKS = 6;
/** Max characters of chunk text per call. */
export const ENTITY_BATCH_CHARS = 9_000;
/** Model calls per run (ingest pass / dream), so a huge first ingest cannot burn the budget. */
export const MAX_ENTITY_BATCHES_PER_RUN = 8;
export const MAX_ENTITIES_PER_BATCH = 20;

export const ENTITY_SYSTEM = `You extract an entity graph for JARVIS, a personal AI assistant, from the user's own material (emails, notes, repos, calendar, CRM, conversations).

Return the people, projects, organisations, places and notable things that matter to the USER, each with:
- kind: person | project | org | place | thing
- name: the canonical name (full name for people, product/repo name for projects)
- aliases: other spellings, handles, nicknames, repo slugs, email local-parts (up to 6)
- summary: one sentence, present tense, concrete ("Owner of Fox Golf; receives the website pitch")
And relations between them: {from, to, kind, note} where kind is a short snake_case verb phrase (works_at, owns, client_of, part_of, located_in, collaborates_with, uses) and from/to are names from the entity list.

Rules: ignore newsletter senders, generic companies and tools unless the material shows the user works with them; never include secrets or credentials; at most ${MAX_ENTITIES_PER_BATCH} entities. Return {"entities": [], "relations": []} when nothing qualifies.`;

export const ENTITY_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    entities: {
      type: "array",
      maxItems: MAX_ENTITIES_PER_BATCH,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: [...mk2.ENTITY_KINDS] },
          name: { type: "string", minLength: 1, maxLength: 200 },
          aliases: { type: "array", items: { type: "string", maxLength: 200 }, maxItems: 6 },
          summary: { type: "string", maxLength: 600 },
        },
        required: ["kind", "name"],
      },
    },
    relations: {
      type: "array",
      maxItems: 40,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          from: { type: "string" },
          to: { type: "string" },
          kind: { type: "string", maxLength: 60 },
          note: { type: "string", maxLength: 300 },
        },
        required: ["from", "to", "kind"],
      },
    },
  },
  required: ["entities", "relations"],
};

const LooseEntity = z.object({
  kind: z.string(),
  name: z.string(),
  aliases: z.array(z.string()).optional(),
  summary: z.string().optional(),
});
const LooseRelation = z.object({ from: z.string(), to: z.string(), kind: z.string(), note: z.string().optional() });

function extractJson(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(trimmed);
  } catch {
    /* fall through */
  }
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      /* give up */
    }
  }
  return undefined;
}

/** Tolerant parser: fenced JSON, prose-embedded JSON, string kinds in any case. */
export function parseEntityOutput(raw: { text?: string; json?: unknown } | string | unknown): { entities: EntityCandidate[]; relations: RelationCandidate[] } {
  let value: unknown;
  if (typeof raw === "string") value = extractJson(raw);
  else if (raw && typeof raw === "object" && ("json" in raw || "text" in raw)) {
    const r = raw as { text?: string; json?: unknown };
    value = r.json !== undefined && r.json !== null ? r.json : typeof r.text === "string" ? extractJson(r.text) : undefined;
  } else value = raw;
  const entities: EntityCandidate[] = [];
  const relations: RelationCandidate[] = [];
  if (!value || typeof value !== "object") return { entities, relations };
  const v = value as { entities?: unknown; relations?: unknown };
  const seen = new Set<string>();
  for (const item of Array.isArray(v.entities) ? v.entities : []) {
    const p = LooseEntity.safeParse(item);
    if (!p.success) continue;
    const kind = p.data.kind.trim().toLowerCase();
    if (!(mk2.ENTITY_KINDS as readonly string[]).includes(kind)) continue;
    const name = p.data.name.replace(/\s+/g, " ").trim().slice(0, 200);
    if (name.length < 2) continue;
    const key = `${kind}:${mk2.normaliseEntityName(name)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entities.push({
      kind: kind as EntityCandidate["kind"],
      name,
      aliases: (p.data.aliases ?? []).map((a) => a.replace(/\s+/g, " ").trim().slice(0, 200)).filter((a) => a.length >= 2).slice(0, 6),
      summary: p.data.summary?.replace(/\s+/g, " ").trim().slice(0, 600) || undefined,
    });
    if (entities.length >= MAX_ENTITIES_PER_BATCH) break;
  }
  for (const item of Array.isArray(v.relations) ? v.relations : []) {
    const p = LooseRelation.safeParse(item);
    if (!p.success) continue;
    const from = p.data.from.trim();
    const to = p.data.to.trim();
    const kind = p.data.kind.trim();
    if (!from || !to || !kind || mk2.normaliseEntityName(from) === mk2.normaliseEntityName(to)) continue;
    relations.push({ from, to, kind, note: p.data.note?.trim().slice(0, 300) || undefined });
    if (relations.length >= 40) break;
  }
  return { entities, relations };
}

export interface ApplyEntitiesResult {
  created: number;
  merged: number;
  relations: number;
  ids: string[];
}

/**
 * Upsert candidates (alias-merging on name/alias match) and store relations
 * whose both ends resolve to a stored entity. Unknown relation endpoints are
 * dropped rather than minting entities the model never described.
 */
export function applyEntityCandidates(input: { entities: EntityCandidate[]; relations: RelationCandidate[] }): ApplyEntitiesResult {
  const out: ApplyEntitiesResult = { created: 0, merged: 0, relations: 0, ids: [] };
  const byName = new Map<string, string>();
  for (const c of input.entities) {
    try {
      const r = mk2.upsertEntity({ kind: c.kind, name: c.name, summary: c.summary, aliases: c.aliases });
      if (r.created) out.created++;
      else out.merged++;
      out.ids.push(r.entity.id);
      byName.set(mk2.normaliseEntityName(c.name), r.entity.id);
      for (const a of c.aliases ?? []) byName.set(mk2.normaliseEntityName(a), r.entity.id);
    } catch (e) {
      hostLog(SCOPE, "debug", "entity upsert failed", { name: c.name, error: (e as Error)?.message ?? String(e) });
    }
  }
  const resolve = (name: string): string | null => byName.get(mk2.normaliseEntityName(name)) ?? mk2.findEntityByName(name)?.id ?? null;
  for (const r of input.relations) {
    const fromId = resolve(r.from);
    const toId = resolve(r.to);
    if (!fromId || !toId || fromId === toId) continue;
    try {
      mk2.upsertRelation({ fromId, toId, kind: r.kind, note: r.note ?? null });
      out.relations++;
    } catch (e) {
      hostLog(SCOPE, "debug", "relation upsert failed", { error: (e as Error)?.message ?? String(e) });
    }
  }
  return out;
}

/** Groups chunks into model-sized batches. Pure. */
export function batchChunks<T extends { text: string }>(chunks: T[], opts: { maxChunks?: number; maxChars?: number } = {}): T[][] {
  const maxChunks = opts.maxChunks ?? ENTITY_BATCH_CHUNKS;
  const maxChars = opts.maxChars ?? ENTITY_BATCH_CHARS;
  const batches: T[][] = [];
  let cur: T[] = [];
  let chars = 0;
  for (const c of chunks) {
    const len = c.text.length;
    if (cur.length && (cur.length >= maxChunks || chars + len > maxChars)) {
      batches.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(c);
    chars += len;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

export interface ExtractEntitiesOptions {
  provider?: Provider | null;
  model?: string;
  maxBatches?: number;
  signal?: AbortSignal;
}

export interface ExtractEntitiesResult {
  status: "ok" | "skipped" | "error";
  reason?: string;
  batches: number;
  chunks: number;
  entities: number;
  relations: number;
}

/** Runs the extractor over `chunks` (already filtered to new material). Never throws. */
export async function extractEntitiesFromChunks(chunks: mk2.KnowledgeDocRow[], opts: ExtractEntitiesOptions = {}): Promise<ExtractEntitiesResult> {
  const res: ExtractEntitiesResult = { status: "ok", batches: 0, chunks: 0, entities: 0, relations: 0 };
  // Memories and conversations are already distilled by the memory extractor; skip the mirror.
  const material = chunks.filter((c) => c.source !== "memories");
  if (material.length === 0) return { ...res, status: "skipped", reason: "no new chunks" };
  const provider = opts.provider !== undefined ? opts.provider : await readyProvider("entity extraction");
  if (!provider || provider.id === "none") return { ...res, status: "skipped", reason: "provider not ready" };
  const known = mk2
    .listEntities({ limit: 60 })
    .map((e) => `- ${e.kind}: ${e.name}${e.aliases.length ? ` (${e.aliases.slice(0, 3).join(", ")})` : ""}`)
    .join("\n");
  const batches = batchChunks(material).slice(0, opts.maxBatches ?? MAX_ENTITY_BATCHES_PER_RUN);
  for (const batch of batches) {
    if (opts.signal?.aborted) break;
    const body = batch.map((c, i) => `### ${i + 1}. [${c.source}] ${c.title}\n${c.text}`).join("\n\n");
    let raw: { text: string; json?: unknown };
    try {
      raw = await provider.complete({
        model: opts.model ?? getFastModel(),
        system: ENTITY_SYSTEM,
        prompt: `${known ? `Known entities (reuse these exact names when the material is about the same thing):\n${known}\n\n` : ""}Material:\n\n${body}\n\nReturn the JSON object now.`,
        jsonSchema: ENTITY_JSON_SCHEMA,
        maxTokens: 1800,
        signal: opts.signal,
      });
    } catch (e) {
      const message = (e as Error)?.message ?? String(e);
      hostLog(SCOPE, "warn", "entity extraction call failed", { error: message });
      return { ...res, status: res.batches ? "ok" : "error", reason: message };
    }
    const parsed = parseEntityOutput(raw);
    const applied = applyEntityCandidates(parsed);
    res.batches++;
    res.chunks += batch.length;
    res.entities += applied.created + applied.merged;
    res.relations += applied.relations;
  }
  return res;
}

/**
 * Timestamp-based pass: every chunk whose `updated_at` (the SOURCE's date) is after
 * `since` (default: the last extraction cursor). The ingest runner uses the exact
 * set of documents it changed instead (see ingest.ts); this remains for callers that
 * want "everything recent" (e.g. a manual catch-up).
 */
export async function extractEntitiesSince(since?: number, opts: ExtractEntitiesOptions = {}): Promise<ExtractEntitiesResult> {
  const from = since ?? getLastEntityExtractAt() ?? 0;
  const startedAt = Date.now();
  const chunks = mk2.listKnowledgeDocsSince(from, { limit: ENTITY_BATCH_CHUNKS * MAX_ENTITY_BATCHES_PER_RUN * 2 });
  const r = await extractEntitiesFromChunks(chunks, opts);
  if (r.status !== "error") setLastEntityExtractAt(startedAt);
  if (r.entities || r.relations) hostLog(SCOPE, "info", `entities extracted: ${r.entities} entities, ${r.relations} relations from ${r.chunks} chunks`);
  return r;
}

/** `entity_lookup`: entity (exact or fuzzy), its relations, and related knowledge/memories. */
export async function lookupEntity(name: string, opts: { knowledgeLimit?: number; memoryLimit?: number } = {}): Promise<EntityLookupResult | null> {
  const q = name.trim();
  if (!q) return null;
  const entity = mk2.findEntityByName(q) ?? mk2.listEntities({ q, limit: 1 })[0] ?? null;
  if (!entity) return null;
  const relations = mk2.listRelationsFor(entity.id, 50).map((relation) => ({
    relation,
    other: mk2.getEntity(relation.fromId === entity.id ? relation.toId : relation.fromId),
  }));
  const query = [entity.name, ...entity.aliases.slice(0, 2)].join(" ");
  let knowledge: EntityLookupResult["knowledge"] = [];
  try {
    knowledge = (await hybridSearch(query, { limit: opts.knowledgeLimit ?? 6 })).map((h) => ({ ...h, text: snippet(h.text, 400) }));
  } catch (e) {
    hostLog(SCOPE, "debug", "entity knowledge search failed", { error: (e as Error)?.message ?? String(e) });
  }
  let memories: EntityLookupResult["memories"] = [];
  try {
    memories = mk2.searchMemories(query, { limit: opts.memoryLimit ?? 6 }).map((h) => ({ id: h.memory.id, kind: h.memory.kind, subject: h.memory.subject, content: h.memory.content }));
  } catch {
    /* no memories */
  }
  return { entity, relations, knowledge, memories };
}
