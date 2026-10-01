// Per-turn context injection (MK2-SPEC §6): profile summary (≤1200 chars) +
// pinned memories + the top-8 FTS hits for the input, deduped and marked used.
import { MEMORY_PROFILE_MAX_CHARS, type Memory } from "@jarvis/shared";
import { hostLog } from "../core/host";
import * as mk2 from "../db/repo-mk2";
import { getProfileText } from "./settings";
import { truncateProfile } from "./profile";

export const CONTEXT_SEARCH_LIMIT = 8;
export const CONTEXT_PINNED_LIMIT = 20;

export interface MemoryContext {
  profileSummary: string;
  memories: { subject: string; content: string }[];
}

export interface MemoryContextOptions {
  searchLimit?: number;
  pinnedLimit?: number;
  /** Mark the returned memories as used (default true). */
  touch?: boolean;
}

/**
 * Builds the memory part of `TurnContext`. Pinned memories come first, then the
 * best search hits for `inputText` that are not already pinned. Never throws:
 * on DB trouble it returns an empty context so the turn still runs.
 */
export async function buildMemoryContext(inputText: string, opts: MemoryContextOptions = {}): Promise<MemoryContext> {
  const profileSummary = truncateProfile(getProfileText(), MEMORY_PROFILE_MAX_CHARS);
  const picked: Memory[] = [];
  const seen = new Set<string>();
  const add = (m: Memory) => {
    if (m.archived || seen.has(m.id)) return;
    seen.add(m.id);
    picked.push(m);
  };
  try {
    for (const m of mk2.listPinnedMemories(opts.pinnedLimit ?? CONTEXT_PINNED_LIMIT)) add(m);
    const q = (inputText ?? "").trim();
    if (q) {
      const limit = opts.searchLimit ?? CONTEXT_SEARCH_LIMIT;
      // Over-fetch so pinned hits do not eat the search budget.
      const hits = mk2.searchMemories(q, { limit: limit + picked.length });
      let taken = 0;
      for (const h of hits) {
        if (taken >= limit) break;
        if (seen.has(h.memory.id)) continue;
        add(h.memory);
        taken++;
      }
    }
    if (opts.touch !== false && picked.length) mk2.touchMemoriesUsed(picked.map((m) => m.id));
  } catch (e) {
    hostLog("memory", "warn", "buildMemoryContext degraded", { error: e });
  }
  return {
    profileSummary,
    memories: picked.map((m) => ({ subject: m.subject, content: m.content })),
  };
}
