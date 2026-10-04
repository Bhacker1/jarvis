// Test scaffolding for the knowledge module: in-memory SQLite + a deterministic
// fake embedder (hashed bag-of-words → 384 dims) so no model is ever loaded.
process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = process.env.JARVIS_DATA_DIR || `${process.env.TMPDIR || "/tmp"}/jarvis-test-knowledge-${process.pid}`;

export const client = await import("../../db/client");
export const mk2 = await import("../../db/repo-mk2");
export const repo = await import("../../db/repo");
export const embeddings = await import("../embeddings");

client.ensureSchema();

export function resetDb() {
  for (const t of ["knowledge_docs", "entities", "relations", "dream_runs", "memories", "messages", "conversations", "events"]) client.sqlite.exec(`DELETE FROM ${t}`);
  for (const t of ["knowledge_fts", "memories_fts"]) {
    try {
      client.sqlite.exec(`DELETE FROM ${t}`);
    } catch {
      /* no FTS */
    }
  }
  client.sqlite.exec("DELETE FROM settings WHERE key LIKE 'knowledge.%' OR key LIKE 'memory.%' OR key LIKE 'profile.%' OR key LIKE 'agent.%' OR key = 'timezone'");
}

/** Deterministic pseudo-embedding: tokens hashed into a 384-dim vector, normalised. Similar texts → similar vectors. */
export function fakeEmbed(text: string): Float32Array {
  const v = new Float32Array(384);
  const toks = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const t of toks) {
    let h = 2166136261;
    for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619) >>> 0;
    v[h % 384] += 1;
    v[(h >>> 8) % 384] += 0.5;
  }
  return embeddings.normalise(v);
}

export const fakeEmbedder = async (texts: string[]) => texts.map(fakeEmbed);
