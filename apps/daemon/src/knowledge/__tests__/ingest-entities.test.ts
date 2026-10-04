import { beforeEach, describe, expect, test } from "bun:test";
import { embeddings, fakeEmbedder, mk2, resetDb } from "./_fixtures";
import type { KnowledgeSource } from "../types";

const ingest = await import("../ingest");
const entities = await import("../entities");
const settings = await import("../settings");
const providerMod = await import("../../memory/provider");
const { FakeProvider } = await import("../../memory/__tests__/_fixtures");

function fakeSource(id: string, docs: () => { sourceRef: string; title: string; text: string }[], opts: { cheap?: boolean; state?: "ready" | "needs_setup" } = {}): KnowledgeSource & { calls: (number | undefined)[] } {
  const src = {
    id,
    label: id,
    cheap: opts.cheap ?? true,
    calls: [] as (number | undefined)[],
    status: () => ({ state: opts.state ?? "ready" }) as const,
    async ingest(ctx, since) {
      src.calls.push(since);
      const keep = new Set<string>();
      for (const d of docs()) {
        keep.add(d.sourceRef);
        ctx.upsert(d);
      }
      for (const ref of ctx.existingRefs()) if (!keep.has(ref)) ctx.remove(ref);
    },
  } satisfies KnowledgeSource & { calls: (number | undefined)[] };
  return src;
}

beforeEach(() => {
  resetDb();
  ingest.clearSources();
  embeddings.setEmbedderForTests(fakeEmbedder);
  providerMod.setProviderForTests(null);
});

describe("ingest", () => {
  test("idempotent by source_ref + hash; updates re-chunk; removed refs are pruned; embeddings fill in", async () => {
    let body = "The Fox Golf site rebuild ships next week. ".repeat(40); // > 800 chars → several chunks
    const src = fakeSource("fake", () => [
      { sourceRef: "doc-1", title: "Fox Golf", text: body },
      { sourceRef: "doc-2", title: "Small", text: "tiny note" },
    ]);
    ingest.registerSource(src);

    const r1 = await ingest.runIngest({ source: "fake", postProcess: false });
    const s1 = r1.sources[0]!;
    expect(s1.inserted).toBe(2);
    expect(s1.updated).toBe(0);
    expect(s1.chunks).toBeGreaterThan(2);
    const chunksBefore = mk2.countKnowledgeDocs({ source: "fake" });
    expect(mk2.listKnowledgeDocsBySourceRef("fake", "doc-1").every((d) => d.chunkIndex >= 0 && d.hash.length === 32)).toBe(true);

    // Same content → unchanged, nothing rewritten.
    const r2 = await ingest.runIngest({ source: "fake", postProcess: false });
    expect(r2.sources[0]!.unchanged).toBe(2);
    expect(r2.sources[0]!.inserted).toBe(0);
    expect(mk2.countKnowledgeDocs({ source: "fake" })).toBe(chunksBefore);

    // Changed content → updated, old chunks replaced.
    body = "Short now.";
    const r3 = await ingest.runIngest({ source: "fake", postProcess: false });
    expect(r3.sources[0]!.updated).toBe(1);
    expect(r3.sources[0]!.unchanged).toBe(1);
    expect(mk2.listKnowledgeDocsBySourceRef("fake", "doc-1").length).toBe(1);

    // Embedding pass fills every missing vector; a second pass has nothing to do.
    expect(await ingest.embedPending()).toBe(mk2.countKnowledgeDocs({ source: "fake" }));
    expect(await ingest.embedPending()).toBe(0);
    expect(mk2.knowledgeSourceStats()[0]).toMatchObject({ source: "fake", docs: 2, embedded: 2 });

    // Last-ingest stats persisted per source + incremental cursor passed as `since`.
    const cursor = settings.getLastIngest("fake")!.finishedAt;
    expect(cursor).toBeGreaterThan(0);
    await ingest.runIngest({ source: "fake", incremental: true, postProcess: false });
    expect(src.calls[src.calls.length - 1]).toBe(cursor);
    expect(settings.getLastIngest("fake")!.incremental).toBe(true);
    expect(src.calls[0]).toBeUndefined();
  });

  test("not-ready sources are skipped with the reason; unknown source → 404 error; concurrent runs → busy", async () => {
    ingest.registerSource(fakeSource("off", () => [{ sourceRef: "x", title: "x", text: "x" }], { state: "needs_setup" }));
    const r = await ingest.runIngest({ postProcess: false });
    expect(r.sources[0]!.error).toContain("needs_setup");
    expect(mk2.countKnowledgeDocs()).toBe(0);
    await expect(ingest.runIngest({ source: "nope" })).rejects.toBeInstanceOf(ingest.UnknownSourceError);
    const p = ingest.runIngest({ postProcess: false });
    await expect(ingest.runIngest({ postProcess: false })).rejects.toBeInstanceOf(ingest.IngestBusyError);
    await p;
  });

  test("after ingest the entity extractor sees exactly the changed documents (not timestamp-dependent)", async () => {
    const provider = new FakeProvider({ completions: [{ text: "", json: { entities: [{ kind: "project", name: "Fox Golf", summary: "Site rebuild." }], relations: [] } }] });
    providerMod.setProviderForTests(provider);
    let text = "Fox Golf rebuild notes.";
    // Source dates are far in the past (like a repo mtime or an old email): a timestamp cursor would miss them.
    const old = Date.now() - 400 * 24 * 60 * 60_000;
    const src = fakeSource("dated", () => [{ sourceRef: "d1", title: "Fox Golf", text, updatedAt: old } as never]);
    ingest.registerSource(src);
    const r1 = await ingest.runIngest({ source: "dated" });
    expect(r1.entitiesUpserted).toBe(1);
    expect(provider.calls.length).toBe(1);
    expect(provider.calls[0]!.prompt).toContain("Fox Golf rebuild notes");
    // Unchanged content → no extractor call at all.
    const r2 = await ingest.runIngest({ source: "dated" });
    expect(r2.entitiesUpserted).toBe(0);
    expect(provider.calls.length).toBe(1);
    // Changed content → extractor sees only the changed doc again.
    text = "Fox Golf rebuild is live noindexed.";
    await ingest.runIngest({ source: "dated" });
    expect(provider.calls.length).toBe(2);
    expect(provider.calls[1]!.prompt).toContain("live noindexed");
    expect(mk2.findEntityByName("fox golf")!.summary).toBe("Site rebuild.");
  });

  test("cheapOnly skips expensive sources; empty docs are skipped", async () => {
    const cheap = fakeSource("cheap", () => [{ sourceRef: "a", title: "a", text: "   " }], { cheap: true });
    const pricey = fakeSource("pricey", () => [{ sourceRef: "b", title: "b", text: "b" }], { cheap: false });
    ingest.registerSource(cheap);
    ingest.registerSource(pricey);
    const r = await ingest.runIngest({ cheapOnly: true, postProcess: false });
    expect(r.sources.map((s) => s.source)).toEqual(["cheap"]);
    expect(r.sources[0]!.skipped).toBe(1);
    expect(pricey.calls.length).toBe(0);
  });
});

describe("entities", () => {
  test("upsert merges on name or alias (case/punctuation-insensitive) and unions aliases", () => {
    const a = mk2.upsertEntity({ kind: "person", name: "Cheri McIntosh", aliases: ["Cheri"], summary: "Runs Fox Golf." });
    expect(a.created).toBe(true);
    const b = mk2.upsertEntity({ kind: "person", name: "cheri mcintosh", aliases: ["C. McIntosh"] });
    expect(b.created).toBe(false);
    expect(b.entity.id).toBe(a.entity.id);
    expect(b.entity.aliases.sort()).toEqual(["C. McIntosh", "Cheri"].sort()); // "cheri mcintosh" is the name itself, not an alias
    expect(b.entity.summary).toBe("Runs Fox Golf."); // empty summary never clears the old one
    const c = mk2.upsertEntity({ kind: "person", name: "Cheri", summary: "Owner of Fox Golf; receives the pitch." });
    expect(c.entity.id).toBe(a.entity.id);
    expect(c.entity.summary).toContain("Owner");
    // Different kind with the same name is a different entity.
    const d = mk2.upsertEntity({ kind: "project", name: "Cheri" });
    expect(d.created).toBe(true);
    expect(mk2.findEntityByName("c. mcintosh")!.id).toBe(a.entity.id);
    expect(mk2.listEntities({ q: "fox" }).map((e) => e.id)).toEqual([a.entity.id]);
  });

  test("parseEntityOutput tolerates fences/prose, drops bad kinds + self-relations; applyEntityCandidates stores relations only between known ends", () => {
    const parsed = entities.parseEntityOutput(
      '```json\n{"entities":[{"kind":"Person","name":"Beni M","aliases":["beni"],"summary":"The user."},{"kind":"project","name":"Fox Golf rebuild"},{"kind":"alien","name":"Zorg"},{"kind":"org","name":"X"}],"relations":[{"from":"Beni M","to":"Fox Golf rebuild","kind":"owns","note":"spec rebuild"},{"from":"beni","to":"Beni M","kind":"is"},{"from":"Beni M","to":"beni m","kind":"same"},{"from":"Beni M","to":"Ghost Corp","kind":"works_at"}]}\n```',
    );
    expect(parsed.entities.map((e) => e.name)).toEqual(["Beni M", "Fox Golf rebuild"]); // "X" too short, "alien" bad kind
    expect(parsed.relations.length).toBe(3); // the literal self-relation ("Beni M" → "beni m") is dropped at parse time
    const applied = entities.applyEntityCandidates(parsed);
    expect(applied.created).toBe(2);
    expect(applied.relations).toBe(1); // alias→name resolves to one entity (dropped); Ghost Corp unknown (dropped)
    const beni = mk2.findEntityByName("beni")!;
    const rels = mk2.listRelationsFor(beni.id);
    expect(rels.length).toBe(1);
    expect(rels[0]!.kind).toBe("owns");
    // Re-applying is idempotent.
    const again = entities.applyEntityCandidates(parsed);
    expect(again.created).toBe(0);
    expect(again.merged).toBe(2);
    expect(mk2.countRelations()).toBe(1);
  });

  test("extractEntitiesFromChunks batches, caps calls, skips the memories mirror, and uses the fast model", async () => {
    const provider = new FakeProvider({
      completions: [{ text: "", json: { entities: [{ kind: "org", name: "Acme Marine", aliases: ["Acme"], summary: "Marina client." }], relations: [] } }],
    });
    const rows = mk2.replaceKnowledgeDoc({ source: "gmail", sourceRef: "m1", title: "Email", hash: "h" }, Array.from({ length: 14 }, (_, i) => ({ text: `chunk ${i} about Acme Marine` })));
    mk2.replaceKnowledgeDoc({ source: "memories", sourceRef: "mem", title: "[fact] x", hash: "h2" }, [{ text: "ignored mirror" }]);
    const all = [...rows, ...mk2.listKnowledgeDocsBySourceRef("memories", "mem")];
    const r = await entities.extractEntitiesFromChunks(all, { provider, maxBatches: 2 });
    expect(r.status).toBe("ok");
    expect(r.batches).toBe(2); // 14 chunks / 6 per batch = 3, capped at 2
    expect(r.chunks).toBe(12);
    expect(provider.calls.length).toBe(2);
    expect(provider.calls[0]!.jsonSchema).toBeDefined();
    expect(provider.calls[0]!.prompt).not.toContain("ignored mirror");
    expect(mk2.findEntityByName("acme")!.summary).toBe("Marina client.");
    expect(mk2.countEntities()).toBe(1);
    const skipped = await entities.extractEntitiesFromChunks([], { provider });
    expect(skipped.status).toBe("skipped");
  });

  test("lookupEntity returns relations with the other end plus knowledge + memories", async () => {
    const p = mk2.upsertEntity({ kind: "person", name: "Cheri McIntosh" }).entity;
    const proj = mk2.upsertEntity({ kind: "project", name: "Fox Golf" }).entity;
    mk2.upsertRelation({ fromId: p.id, toId: proj.id, kind: "owns" });
    mk2.replaceKnowledgeDoc({ source: "gmail", sourceRef: "m", title: "Email: Fox Golf", hash: "h" }, [{ text: "Cheri McIntosh asked about the Fox Golf site." }]);
    mk2.insertMemory({ kind: "person", subject: "Cheri McIntosh", content: "Runs Fox Golf.", source: "user" });
    const r = (await entities.lookupEntity("cheri mcintosh"))!;
    expect(r.entity.id).toBe(p.id);
    expect(r.relations[0]!.other!.id).toBe(proj.id);
    expect(r.knowledge.length).toBe(1);
    expect(r.memories[0]!.subject).toBe("Cheri McIntosh");
    expect(await entities.lookupEntity("nobody")).toBeNull();
  });
});
