// Mirrors the structured `memories` table as knowledge docs (source "memories",
// source_ref = memory id) so one hybrid search covers memories and knowledge —
// and so memories get vectors without a schema change. Archived rows are pruned.
import * as mk2 from "../../db/repo-mk2";
import type { KnowledgeSource } from "../types";

export const memoriesSource: KnowledgeSource = {
  id: "memories",
  label: "Memories",
  cheap: true,
  status: () => ({ state: "ready", detail: `${mk2.countMemories()} active memories` }),
  async ingest(ctx) {
    const live = mk2.listMemories({ limit: 20_000 });
    const keep = new Set<string>();
    for (const m of live) {
      keep.add(m.id);
      ctx.upsert({ sourceRef: m.id, title: `[${m.kind}] ${m.subject}`, text: `${m.subject} — ${m.content}`, updatedAt: m.updatedAt });
    }
    for (const ref of ctx.existingRefs()) if (!keep.has(ref)) ctx.remove(ref);
  },
};
