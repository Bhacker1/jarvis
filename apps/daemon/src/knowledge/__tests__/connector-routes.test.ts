import { beforeEach, describe, expect, test } from "bun:test";
import type { ToolContext } from "@jarvis/core";
import { embeddings, fakeEmbed, fakeEmbedder, mk2, resetDb } from "./_fixtures";
import type { KnowledgeSource } from "../types";

const knowledge = await import("../index");
const routes = (await import("../../server/routes/knowledge")).default;
const memoryRoutes = (await import("../../server/routes/memory")).default;
const providerMod = await import("../../memory/provider");

const ctx = (): ToolContext => ({
  actor: { kind: "agent", conversationId: "main", turnId: "t" },
  dataDir: "/tmp",
  getSecret: () => null,
  getSetting: (_k, fb) => fb,
  setSetting: () => {},
  emit: () => {},
  log: () => {},
  callTool: async () => ({ content: [] }),
});
const tools = () => Object.fromEntries(knowledge.knowledgeConnector.tools({} as never).map((t) => [t.name, t]));
const req = (path: string, method = "GET", body?: unknown) =>
  routes.request(path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

const fake: KnowledgeSource = {
  id: "fake",
  label: "Fake",
  cheap: true,
  status: () => ({ state: "ready" }),
  async ingest(c) {
    c.upsert({ sourceRef: "k1", title: "Kokoro notes", text: "Kokoro TTS runs under Bun via kokoro-js; weights cached in models/." });
    c.upsert({ sourceRef: "k2", title: "Taxes", text: "File the quarterly return by the 15th." });
  },
};

beforeEach(() => {
  resetDb();
  knowledge.clearSources();
  knowledge.registerSource(fake);
  embeddings.setEmbedderForTests(fakeEmbedder);
  providerMod.setProviderForTests(null);
});

describe("knowledge connector", () => {
  test("shape, risks, status, self-test", async () => {
    const t = tools();
    expect(knowledge.knowledgeConnector.id).toBe("knowledge");
    expect(Object.keys(t).sort()).toEqual(["entity_lookup", "ingest_source", "knowledge_search"]);
    expect(t.knowledge_search!.risk).toBe("read");
    expect(t.entity_lookup!.risk).toBe("read");
    expect(t.ingest_source!.risk).toBe("write");
    expect(await knowledge.knowledgeConnector.status({} as never)).toMatchObject({ state: "ready" });
    expect((await knowledge.knowledgeConnector.selfTest!({} as never)).ok).toBe(true);
  });

  test("ingest_source → knowledge_search → entity_lookup", async () => {
    const t = tools();
    const ing = await t.ingest_source!.run(ctx(), { source: "fake" });
    expect(ing.isError).toBeFalsy();
    expect(ing.summary).toContain("+2");
    const bad = await t.ingest_source!.run(ctx(), { source: "nope" });
    expect(bad.isError).toBe(true);

    const s = await t.knowledge_search!.run(ctx(), { query: "kokoro" });
    expect((s.content[0] as { text: string }).text).toContain("[fake] Kokoro notes");
    const none = await t.knowledge_search!.run(ctx(), { query: "zzzz qqqq", sources: ["fake"] });
    expect((none.content[0] as { text: string }).text).toContain("No knowledge matches");

    mk2.upsertEntity({ kind: "project", name: "Kokoro", aliases: ["kokoro-js"], summary: "Local TTS." });
    const e = await t.entity_lookup!.run(ctx(), { name: "kokoro-js" });
    expect((e.content[0] as { text: string }).text).toContain("Kokoro — project");
    const miss = await t.entity_lookup!.run(ctx(), { name: "Nobody Here" });
    expect((miss.content[0] as { text: string }).text).toContain("No entity");
  });
});

describe("/api/knowledge routes", () => {
  test("stats, sources, ingest, search, entities, dreams", async () => {
    const empty = (await (await req("/")).json()) as { chunks: number; embedder: { ready: boolean }; sources: number };
    expect(empty.chunks).toBe(0);
    expect(empty.sources).toBe(1);
    expect(empty.embedder.ready).toBe(true);

    expect((await req("/ingest", "POST", { source: "nope" })).status).toBe(404);
    const ing = (await (await req("/ingest", "POST", { source: "fake" })).json()) as { sources: { inserted: number }[]; embedded: number };
    expect(ing.sources[0]!.inserted).toBe(2);
    expect(ing.embedded).toBe(2);

    const src = (await (await req("/sources")).json()) as { id: string; docs: number; embedded: number; lastIngestAt: number | null; status: { state: string } }[];
    expect(src[0]).toMatchObject({ id: "fake", docs: 2, embedded: 2, status: { state: "ready" } });
    expect(src[0]!.lastIngestAt).toBeGreaterThan(0);

    const hits = (await (await req("/search?q=kokoro")).json()) as { source: string; snippet: string; via: string[] }[];
    expect(hits.length).toBe(1);
    expect(hits[0]!.snippet).toContain("Kokoro");
    expect((await req("/search")).status).toBe(400);
    expect(((await (await req("/search?q=kokoro&sources=other")).json()) as unknown[]).length).toBe(0);

    const e = mk2.upsertEntity({ kind: "person", name: "Cheri McIntosh", aliases: ["Cheri"] }).entity;
    const list = (await (await req("/entities?kind=person")).json()) as { id: string }[];
    expect(list[0]!.id).toBe(e.id);
    expect((await req("/entities?kind=robot")).status).toBe(400);
    const one = (await (await req(`/entities/${e.id}`)).json()) as { entity: { id: string } };
    expect(one.entity.id).toBe(e.id);
    expect((await req("/entities/lookup?name=cheri")).status).toBe(200);
    expect((await req("/entities/lookup?name=zzz")).status).toBe(404);

    const d = (await (await req("/dream", "POST")).json()) as { id: string; finishedAt: number | null; stats: { provider: string | null } };
    expect(d.finishedAt).not.toBeNull();
    expect(d.stats.provider).toBeNull();
    const dreams = (await (await req("/dreams")).json()) as { id: string }[];
    expect(dreams[0]!.id).toBe(d.id);
    const st = (await (await req("/status")).json()) as { ingesting: boolean; dreaming: boolean; fts: boolean };
    expect(st.ingesting).toBe(false);
    expect(st.dreaming).toBe(false);
  });

  test("GET /api/memory/context returns the hybrid context without touching memories", async () => {
    const m = mk2.insertMemory({ kind: "fact", subject: "Kokoro", content: "Kokoro is the local TTS.", source: "user" });
    mk2.replaceKnowledgeDoc({ source: "fake", sourceRef: "k", title: "Kokoro notes", hash: "h" }, [{ text: "Kokoro TTS runs under Bun.", embedding: fakeEmbed("Kokoro TTS runs under Bun.") }]);
    const r = await memoryRoutes.request("/context?q=kokoro");
    expect(r.status).toBe(200);
    const body = (await r.json()) as { memories: { subject: string }[]; knowledge: { source: string }[]; chars: number };
    expect(body.memories[0]!.subject).toBe("Kokoro");
    expect(body.knowledge[0]!.source).toBe("fake");
    expect(body.chars).toBeLessThanOrEqual(2500);
    expect(mk2.getMemory(m.id)!.lastUsedAt).toBeNull();
  });

  test("scheduler: dailyIsDue honours hour/minute and once-per-day", () => {
    const tz = "UTC";
    const at = (h: number, m: number) => Date.UTC(2026, 9, 4, h, m);
    expect(knowledge.dailyIsDue(at(3, 29), null, tz, 3, 30)).toBe(false);
    expect(knowledge.dailyIsDue(at(3, 30), null, tz, 3, 30)).toBe(true);
    expect(knowledge.dailyIsDue(at(3, 45), at(3, 31), tz, 3, 30)).toBe(false);
    expect(knowledge.dailyIsDue(at(3, 45), at(3, 31) - 24 * 60 * 60_000, tz, 3, 30)).toBe(true);
    expect(knowledge.dailyIsDue(at(4, 0), null, tz, 3, 30)).toBe(false);
  });
});
