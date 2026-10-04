import { beforeEach, describe, expect, test } from "bun:test";
import type { Memory } from "@jarvis/shared";
import { embeddings, fakeEmbedder, mk2, repo, resetDb } from "./_fixtures";

const dream = await import("../dream");
const ingest = await import("../ingest");
const context = await import("../../memory/context");
const providerMod = await import("../../memory/provider");
const { FakeProvider } = await import("../../memory/__tests__/_fixtures");
const { memoriesSource } = await import("../sources/memories");

const DAY = 24 * 60 * 60_000;

function mem(over: Partial<Memory> & { subject: string; content: string }): Memory {
  return {
    id: over.id ?? crypto.randomUUID(),
    kind: over.kind ?? "fact",
    subject: over.subject,
    content: over.content,
    confidence: over.confidence ?? 0.8,
    source: over.source ?? "conversation",
    sourceRef: null,
    createdAt: over.createdAt ?? 0,
    updatedAt: over.updatedAt ?? 0,
    lastUsedAt: over.lastUsedAt ?? null,
    pinned: over.pinned ?? false,
    archived: over.archived ?? false,
  };
}

beforeEach(() => {
  resetDb();
  ingest.clearSources();
  embeddings.setEmbedderForTests(fakeEmbedder);
  providerMod.setProviderForTests(null);
});

describe("dream rules", () => {
  test("planMerges keeps pinned > user > confident > newest, never drops a protected row, leaves two protected rows alone", () => {
    const a = mem({ subject: "Mac RAM", content: "The Mac has 16 GB of RAM.", confidence: 0.7, updatedAt: 1 });
    const b = mem({ subject: "Mac RAM", content: "The Mac has 16 GB of RAM installed.", confidence: 0.9, updatedAt: 2 });
    const plans = dream.planMerges([a, b]);
    expect(plans.length).toBe(1);
    expect(plans[0]!.keep.id).toBe(b.id);
    expect(plans[0]!.drop.id).toBe(a.id);

    const pinned = mem({ subject: "Mac RAM", content: "The Mac has 16 GB of RAM.", confidence: 0.5, pinned: true });
    const p2 = dream.planMerges([b, pinned]);
    expect(p2[0]!.keep.id).toBe(pinned.id);
    expect(p2[0]!.drop.id).toBe(b.id);

    const user = mem({ subject: "Mac RAM", content: "The Mac has 16 GB of RAM.", source: "user" });
    expect(dream.planMerges([pinned, user])).toEqual([]); // both protected
    const other = mem({ subject: "Timezone", content: "America/New_York.", kind: "fact" });
    expect(dream.planMerges([a, other])).toEqual([]);
    const diffKind = mem({ subject: "Mac RAM", content: "The Mac has 16 GB of RAM.", kind: "preference" });
    expect(dream.planMerges([a, diffKind])).toEqual([]);
  });

  test("planDecay decays only stale unprotected rows and archives below the floor", () => {
    const now = 100 * DAY;
    const stale = mem({ subject: "Old", content: "Stale fact.", confidence: 0.5, updatedAt: now - 40 * DAY });
    const fading = mem({ subject: "Faint", content: "Nearly gone.", confidence: 0.32, updatedAt: now - 90 * DAY, lastUsedAt: now - 60 * DAY });
    const fresh = mem({ subject: "Fresh", content: "Used yesterday.", confidence: 0.5, updatedAt: now - 40 * DAY, lastUsedAt: now - DAY });
    const pinned = mem({ subject: "Pin", content: "Pinned.", confidence: 0.5, updatedAt: now - 400 * DAY, pinned: true });
    const user = mem({ subject: "U", content: "User said.", confidence: 0.5, updatedAt: now - 400 * DAY, source: "user" });
    const plans = dream.planDecay([stale, fading, fresh, pinned, user], now);
    expect(plans.map((p) => p.memory.id).sort()).toEqual([stale.id, fading.id].sort());
    expect(plans.find((p) => p.memory.id === stale.id)).toMatchObject({ confidence: 0.45, archive: false });
    expect(plans.find((p) => p.memory.id === fading.id)).toMatchObject({ confidence: 0.288, archive: true });
  });

  test("pairTurns pairs user → assistant and keeps dangling user text", () => {
    const turns = dream.pairTurns("c1", [
      { role: "user", text: "hi" },
      { role: "assistant", text: "hello" },
      { role: "user", text: "remember my dog is Rex" },
      { role: "user", text: "and cat is Tom" },
    ]);
    expect(turns.length).toBe(3);
    expect(turns[0]).toMatchObject({ userText: "hi", assistantText: "hello" });
    expect(turns[2]).toMatchObject({ userText: "and cat is Tom", assistantText: "" });
  });

  test("runDream end to end: extracts facts, merges + decays (protecting pinned/user), writes briefs, records dream_runs", async () => {
    const now = Date.now();
    repo.setSetting("memory.profile", ""); // no hand-written profile
    // Day's conversation.
    mk2.createConversation({ id: "main", title: "Main" });
    mk2.appendMessages("main", [
      { role: "user", content: "My dog is called Rex.", text: "My dog is called Rex.", createdAt: now - 3600_000 },
      { role: "assistant", content: "Noted.", text: "Noted.", createdAt: now - 3599_000 },
    ]);
    // Duplicates: a pinned one must survive, the loose paraphrase is archived.
    const pinned = mk2.insertMemory({ kind: "fact", subject: "Mac RAM", content: "The Mac has 16 GB of RAM.", source: "user", pinned: true, confidence: 0.6 });
    const dup = mk2.insertMemory({ kind: "fact", subject: "Mac RAM", content: "The Mac has 16 GB of RAM installed.", source: "conversation", confidence: 0.9 });
    // Stale unused conversation memory → decays; stale user memory → untouched.
    const stale = mk2.insertMemory({ kind: "fact", subject: "Old laptop", content: "Used a 2015 laptop.", source: "conversation", confidence: 0.5 });
    const userStale = mk2.insertMemory({ kind: "fact", subject: "Birthday", content: "Born in March.", source: "user", confidence: 0.5 });
    const old = now - 45 * DAY;
    for (const id of [stale.id, userStale.id]) {
      // backdate via raw SQL (updateMemory stamps now)
      (await import("./_fixtures")).client.sqlite.query("UPDATE memories SET updated_at = ?, created_at = ?, last_used_at = NULL WHERE id = ?").run(old, old, id);
    }
    // An active project entity → one brief.
    mk2.upsertEntity({ kind: "project", name: "Fox Golf rebuild", summary: "Spec rebuild of golfthefox.com for Cheri." });

    const provider = new FakeProvider({
      completions: [
        { text: "", json: { facts: [{ kind: "fact", subject: "Dog", content: "The user's dog is called Rex.", confidence: 0.95, durable: true }] } }, // extractor
        { text: "Fox Golf rebuild is a spec rebuild of golfthefox.com; status: live noindexed; next: send the pitch to Cheri." }, // brief
        { text: "**Who**\n- Owns a dog called Rex." }, // profile
      ],
    });
    const run = await dream.runDream({ provider, now, ingest: false });
    expect(run.finishedAt).not.toBeNull();
    const stats = run.stats as Record<string, number | boolean | string | null>;
    expect(stats.conversationsRead).toBe(1);
    expect(stats.factsInserted).toBe(1);
    expect(stats.memoriesMerged).toBe(1);
    expect(stats.memoriesDecayed).toBe(1);
    expect(stats.briefsWritten).toBe(1);
    expect(stats.profileRefreshed).toBe(true);
    expect(stats.provider).toBe("mock");

    expect(mk2.getMemory(pinned.id)!.archived).toBe(false);
    expect(mk2.getMemory(pinned.id)!.confidence).toBeCloseTo(0.9, 5); // absorbed the dup's confidence
    expect(mk2.getMemory(dup.id)!.archived).toBe(true);
    expect(mk2.getMemory(stale.id)!.confidence).toBeCloseTo(0.45, 5);
    expect(mk2.getMemory(userStale.id)!.confidence).toBe(0.5);
    expect(mk2.getMemory(userStale.id)!.archived).toBe(false);
    const dog = mk2.listMemories({ kind: "fact" }).find((m) => m.subject === "Dog");
    expect(dog?.content).toContain("Rex");
    const brief = mk2.listMemories({ kind: "project" }).find((m) => m.subject.endsWith(dream.BRIEF_SUBJECT_SUFFIX));
    expect(brief?.content).toContain("Cheri");
    expect(brief?.source).toBe("system");
    expect(repo.getSetting("memory.profile", "")).toContain("Rex");
    expect(mk2.listDreamRuns()[0]!.id).toBe(run.id);
    expect(mk2.lastDreamRun()!.id).toBe(run.id);

    // Without a provider the dream still runs the deterministic parts and notes the gaps.
    const run2 = await dream.runDream({ provider: null, now: now + 1000, ingest: false });
    expect((run2.stats as { provider: string | null }).provider).toBeNull();
    expect(run2.notes ?? "").toContain("profile");
  });
});

describe("buildMemoryContext (hybrid + knowledge)", () => {
  test("pinned first, hybrid hits (FTS ∪ vector via the memories mirror), then ≤4 source-labelled knowledge snippets ≤300 chars", async () => {
    repo.setSetting("memory.profile", "**Who**\n- Beni.");
    const pinned = mk2.insertMemory({ kind: "preference", subject: "Address", content: "Address the user as sir.", pinned: true, source: "user" });
    const lexical = mk2.insertMemory({ kind: "project", subject: "Fox Golf rebuild", content: "Spec rebuild of golfthefox.com.", source: "user" });
    // Semantic-only: no shared token with the query, but the mirror's vector says "fox golf".
    const semantic = mk2.insertMemory({ kind: "person", subject: "Cheri McIntosh", content: "Owner who receives the website pitch.", source: "user" });
    mk2.insertMemory({ kind: "fact", subject: "Mac RAM", content: "16 GB.", source: "user" });
    ingest.registerSource(memoriesSource);
    await ingest.runIngest({ source: "memories", postProcess: false });
    // Overwrite the semantic memory's mirror vector to look like the query.
    const mirror = mk2.listKnowledgeDocsBySourceRef("memories", semantic.id);
    for (const d of mirror) mk2.setKnowledgeEmbedding(d.id, (await import("./_fixtures")).fakeEmbed("fox golf website status"));
    await ingest.embedPending();
    // Knowledge from other sources.
    mk2.replaceKnowledgeDoc({ source: "gmail", sourceRef: "m1", title: "Email: Fox Golf pitch", hash: "h1" }, [
      { text: `Cheri, here is the Fox Golf site demo. ${"Details ".repeat(80)}`, embedding: (await import("./_fixtures")).fakeEmbed("fox golf site demo") },
    ]);
    mk2.replaceKnowledgeDoc({ source: "repos", sourceRef: "/golf-the-fox", title: "Repo: golf-the-fox", hash: "h2" }, [{ text: "golf-the-fox: Fox Golf rebuild, live noindexed." }]);

    const ctx = await context.buildMemoryContext("what is the status of the fox golf site?");
    expect(ctx.memories[0]).toEqual({ subject: "Address", content: "Address the user as sir." });
    expect(ctx.memories.find((m) => m.subject === "Fox Golf rebuild")).toBeDefined();
    expect(ctx.memories.find((m) => m.subject === "Cheri McIntosh")).toBeDefined(); // vector-only hit
    expect(ctx.memories.find((m) => m.subject === "Mac RAM")).toBeUndefined();
    expect(ctx.knowledge.length).toBe(2);
    expect(ctx.knowledge.every((k) => k.snippet.length <= 300)).toBe(true);
    expect(ctx.knowledge.map((k) => k.source).sort()).toEqual(["gmail", "repos"]);
    const folded = ctx.memories.filter((m) => m.subject.startsWith("["));
    expect(folded.length).toBe(2);
    expect(folded[0]!.subject).toMatch(/^\[(gmail|repos)\] /);
    expect(mk2.getMemory(pinned.id)!.lastUsedAt).not.toBeNull();
    expect(mk2.getMemory(lexical.id)!.lastUsedAt).not.toBeNull();
    for (const m of ctx.memories) expect(Object.keys(m).sort()).toEqual(["content", "subject"]);
  });

  test("total stays ≤ 2,500 chars and ≤ 12 items: knowledge is trimmed first, then hits; pinned survive", async () => {
    repo.setSetting("memory.profile", "P".repeat(1200));
    for (let i = 0; i < 3; i++) mk2.insertMemory({ kind: "fact", subject: `Pinned ${i}`, content: `${"p".repeat(150)} widget`, pinned: true, source: "user" });
    for (let i = 0; i < 15; i++) mk2.insertMemory({ kind: "fact", subject: `Widget ${i}`, content: `Widget number ${i} is blue. ${"x".repeat(120)}`, source: "user" });
    for (let i = 0; i < 6; i++) mk2.replaceKnowledgeDoc({ source: "documents", sourceRef: `/d/${i}.md`, title: `widget notes ${i}`, hash: `h${i}` }, [{ text: `blue widget ${i} ${"y".repeat(400)}` }]);

    const ctx = await context.buildMemoryContext("tell me about the blue widget", { vector: false });
    const chars = ctx.profileSummary.length + ctx.memories.reduce((n, m) => n + m.subject.length + m.content.length + 4, 0);
    expect(chars).toBeLessThanOrEqual(2500);
    expect(ctx.memories.length).toBeLessThanOrEqual(12);
    expect(ctx.memories.slice(0, 3).every((m) => m.subject.startsWith("Pinned"))).toBe(true);
    // Budget math is deterministic.
    const take = context.fitToBudget("x".repeat(2400), { pinned: [{ subject: "a", content: "b" }], hits: [{ subject: "c", content: "d".repeat(100) }], knowledge: [{ subject: "e", content: "f".repeat(100) }] }, 2500);
    expect(take).toEqual({ pinned: 1, hits: 0, knowledge: 0 });

    const empty = await context.buildMemoryContext("");
    expect(empty.knowledge).toEqual([]);
    expect(empty.memories.length).toBe(3); // pinned only
    expect(empty.memories.every((m) => m.subject.startsWith("Pinned"))).toBe(true);
  });

  test("works with no embedder and no knowledge rows (pure FTS path)", async () => {
    embeddings.setEmbedderForTests(null);
    for (let i = 0; i < 10; i++) mk2.insertMemory({ kind: "fact", subject: `Widget ${i}`, content: `Widget number ${i} is blue.`, source: "user" });
    const ctx = await context.buildMemoryContext("blue widget");
    expect(ctx.memories.length).toBe(8);
    expect(ctx.knowledge).toEqual([]);
  });
});
