import { beforeEach, describe, expect, test } from "bun:test";
import { embeddings, fakeEmbed, fakeEmbedder, mk2, resetDb } from "./_fixtures";

const chunk = await import("../chunk");
const search = await import("../search");

beforeEach(() => {
  resetDb();
  embeddings.setEmbedderForTests(fakeEmbedder);
});

describe("chunkText", () => {
  test("short text is one chunk; long text overlaps by ~100 chars and never drops content", () => {
    expect(chunk.chunkText("hello world")).toEqual(["hello world"]);
    expect(chunk.chunkText("   \n\n ")).toEqual([]);
    const words = Array.from({ length: 600 }, (_, i) => `w${i}`).join(" "); // ~3.3k chars
    const parts = chunk.chunkText(words, { size: 800, overlap: 100 });
    expect(parts.length).toBeGreaterThanOrEqual(4);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(800);
    // Every word survives somewhere.
    const joined = parts.join(" ");
    for (let i = 0; i < 600; i += 37) expect(joined).toContain(`w${i}`);
    // Consecutive chunks overlap (share the tail of the previous).
    const lastWord = parts[0]!.trim().split(" ").pop()!;
    expect(parts[1]!.slice(0, 130)).toContain(lastWord);
    expect(parts[1]!.indexOf(lastWord)).toBeLessThan(110);
  });

  test("prefers paragraph / sentence boundaries", () => {
    const para = `${"a".repeat(650)}.\n\n${"b".repeat(650)}.`;
    const parts = chunk.chunkText(para, { size: 800, overlap: 100 });
    expect(parts[0]!.endsWith(".")).toBe(true);
    expect(parts.length).toBe(2);
  });

  test("hashText is stable and snippet cuts at a word", () => {
    expect(chunk.hashText("abc")).toBe(chunk.hashText("abc"));
    expect(chunk.hashText("abc")).not.toBe(chunk.hashText("abd"));
    const s = chunk.snippet("the quick brown fox jumps over the lazy dog again and again", 30);
    expect(s.length).toBeLessThanOrEqual(30);
    expect(s.endsWith("…")).toBe(true);
    expect(s).not.toMatch(/\S…$/.source.replace("…", "x"));
  });
});

describe("cosine + fusion", () => {
  test("cosine ranks the closer fake vector first; mismatched dims score 0", () => {
    const q = fakeEmbed("kokoro voice synthesis");
    const a = fakeEmbed("kokoro voice model for speech synthesis");
    const b = fakeEmbed("quarterly tax filing deadline");
    expect(embeddings.cosine(q, a)).toBeGreaterThan(embeddings.cosine(q, b));
    expect(embeddings.cosine(q, new Float32Array(3))).toBe(0);
    const ranked = search.rankByCosine(q, [{ id: "b", embedding: b }, { id: "a", embedding: a }], 5, 0);
    expect(ranked[0]!.id).toBe("a");
  });

  test("fuseRanks: items in both lists outrank single-list items; ties break on best rank", () => {
    const fts = [{ id: "x", score: 9 }, { id: "y", score: 8 }, { id: "z", score: 7 }];
    const vec = [{ id: "y", score: 0.9 }, { id: "w", score: 0.8 }];
    const fused = search.fuseRanks([fts, vec]);
    expect(fused[0]!.id).toBe("y");
    expect(fused[0]!.lists).toEqual([0, 1]);
    expect(fused.map((f) => f.id)).toEqual(["y", "x", "w", "z"]);
    expect(fused[1]!.score).toBeCloseTo(1 / 61, 6);
  });

  test("hybridSearch fuses FTS + vector and dedupes to one hit per document", async () => {
    const a = mk2.replaceKnowledgeDoc({ source: "repos", sourceRef: "/r/jarvis", title: "Repo: jarvis", hash: "h1" }, [
      { text: "Kokoro TTS runs locally through kokoro-js under Bun.", embedding: fakeEmbed("Kokoro TTS runs locally through kokoro-js under Bun.") },
      { text: "The voice module queues speech and falls back to macOS say.", embedding: fakeEmbed("voice module queues speech falls back to say") },
    ]);
    mk2.replaceKnowledgeDoc({ source: "gmail", sourceRef: "m1", title: "Email: invoice", hash: "h2" }, [
      { text: "Your invoice for October is attached.", embedding: fakeEmbed("invoice October attached") },
    ]);
    expect(a.length).toBe(2);
    const hits = await search.hybridSearch("kokoro voice", { limit: 5 });
    expect(hits.length).toBe(1); // repo doc once (two chunks match); the invoice email is unrelated
    expect(hits[0]!.source).toBe("repos");
    expect(hits[0]!.via).toContain("fts");
    expect(hits[0]!.via).toContain("vector");
    const both = await search.hybridSearch("kokoro voice invoice", { limit: 5 });
    expect(both.map((h) => h.source).sort()).toEqual(["gmail", "repos"]); // still one hit per document
    const onlyGmail = await search.hybridSearch("kokoro", { sources: ["gmail"], limit: 5, vector: false });
    expect(onlyGmail.length).toBe(0);
  });

  test("vector-only hit (no lexical overlap) still surfaces; no embedder → FTS only", async () => {
    mk2.replaceKnowledgeDoc({ source: "documents", sourceRef: "/d/a.md", title: "notes", hash: "h" }, [
      { text: "alpha beta gamma", embedding: fakeEmbed("kokoro speech") }, // vector says kokoro, text does not
    ]);
    const withVec = await search.hybridSearch("kokoro speech", { limit: 3 });
    expect(withVec.length).toBe(1);
    expect(withVec[0]!.via).toEqual(["vector"]);
    embeddings.setEmbedderForTests(null);
    const noVec = await search.hybridSearch("kokoro speech", { limit: 3 });
    expect(noVec.length).toBe(0);
    expect(embeddings.embedderStatus().ready).toBe(false);
  });
});
