// Dreaming (roadmap 3d): nightly at 03:30 local (and POST /api/knowledge/dream)
// JARVIS consolidates the day — conversations + events → durable memories via
// the memory extractor, merges near-duplicate memories, decays stale unused
// ones, refreshes the profile, writes one "project brief" memory per active
// project entity, and records a dream_runs row. Pinned and user-asserted
// memories are never archived, merged away or decayed.
import type { Provider } from "@jarvis/core";
import { PULSE_CONVERSATION_ID, type Memory } from "@jarvis/shared";
import { hostLog } from "../core/host";
import * as mk2 from "../db/repo-mk2";
import { applyCandidates, extractFromTurn, parseExtractorOutput, type TurnPayload } from "../memory/extract";
import { isProfileThrottled, regenerateProfile } from "../memory/profile";
import { isProviderReady, readyProvider } from "../memory/provider";
import { getFastModel } from "../memory/settings";
import { snippet } from "./chunk";
import { embedPending, runIngest } from "./ingest";
import { hybridSearch } from "./search";
import { getLastDreamAt, setLastDreamAt } from "./settings";
import type { DreamStats } from "./types";

const SCOPE = "knowledge:dream";

// ---- rules (pure, exported for tests) ---------------------------------------

/** Same-kind memories at/above this similarity are merged into one. */
export const MERGE_THRESHOLD = 0.85;
/** A memory unused for this long starts decaying. */
export const DECAY_AFTER_MS = 30 * 24 * 60 * 60_000;
/** Multiplier applied per dream to a stale memory's confidence. */
export const DECAY_FACTOR = 0.9;
/** Below this (and stale) a memory is archived — never deleted. */
export const ARCHIVE_BELOW = 0.3;
/** Project briefs written per dream at most. */
export const MAX_BRIEFS = 10;
/** An entity touched within this window counts as "active". */
export const ACTIVE_ENTITY_MS = 30 * 24 * 60 * 60_000;
export const BRIEF_SUBJECT_SUFFIX = " — brief";

export const isProtected = (m: Memory) => m.pinned || m.source === "user";

export interface MergePlan {
  keep: Memory;
  drop: Memory;
  score: number;
}

/**
 * Pairs of same-kind, near-duplicate active memories. The survivor is the
 * pinned one, else the user-asserted one, else the more confident, else the
 * most recently updated. Pairs where BOTH are protected are left alone (the
 * user wrote both on purpose); a protected row is never the `drop` side.
 */
export function planMerges(memories: Memory[], threshold = MERGE_THRESHOLD): MergePlan[] {
  const active = memories.filter((m) => !m.archived);
  const dropped = new Set<string>();
  const plans: MergePlan[] = [];
  const rank = (m: Memory) => (m.pinned ? 4 : 0) + (m.source === "user" ? 2 : 0);
  for (let i = 0; i < active.length; i++) {
    const a = active[i]!;
    if (dropped.has(a.id)) continue;
    for (let j = i + 1; j < active.length; j++) {
      const b = active[j]!;
      if (dropped.has(b.id) || a.kind !== b.kind) continue;
      if (isProtected(a) && isProtected(b)) continue;
      const score = mk2.memorySimilarity(a, b);
      if (score < threshold) continue;
      let keep = a;
      let drop = b;
      if (rank(b) > rank(a) || (rank(b) === rank(a) && (b.confidence > a.confidence || (b.confidence === a.confidence && b.updatedAt > a.updatedAt)))) {
        keep = b;
        drop = a;
      }
      if (isProtected(drop)) continue;
      dropped.add(drop.id);
      plans.push({ keep, drop, score });
      if (drop === a) break;
    }
  }
  return plans;
}

export interface DecayPlan {
  memory: Memory;
  confidence: number;
  archive: boolean;
}

/** Confidence decay for stale, unprotected memories. Pure. */
export function planDecay(candidates: Memory[], now = Date.now(), opts: { factor?: number; archiveBelow?: number; after?: number } = {}): DecayPlan[] {
  const factor = opts.factor ?? DECAY_FACTOR;
  const archiveBelow = opts.archiveBelow ?? ARCHIVE_BELOW;
  const after = opts.after ?? DECAY_AFTER_MS;
  const out: DecayPlan[] = [];
  for (const m of candidates) {
    if (m.archived || isProtected(m)) continue;
    const lastTouch = Math.max(m.lastUsedAt ?? 0, m.updatedAt);
    if (now - lastTouch < after) continue;
    const confidence = Math.round(m.confidence * factor * 1000) / 1000;
    out.push({ memory: m, confidence, archive: confidence < archiveBelow });
  }
  return out;
}

/** Pairs consecutive user → assistant messages of one conversation into TurnPayloads. */
export function pairTurns(conversationId: string, messages: { role: string; text: string }[]): TurnPayload[] {
  const turns: TurnPayload[] = [];
  let pendingUser: string | null = null;
  for (const m of messages) {
    const text = (m.text ?? "").trim();
    if (m.role === "user") {
      if (pendingUser) turns.push({ conversationId, userText: pendingUser, assistantText: "", status: "succeeded" });
      pendingUser = text || null;
    } else if (m.role === "assistant") {
      if (pendingUser || text) turns.push({ conversationId, userText: pendingUser ?? "", assistantText: text, status: "succeeded" });
      pendingUser = null;
    }
  }
  if (pendingUser) turns.push({ conversationId, userText: pendingUser, assistantText: "", status: "succeeded" });
  return turns.filter((t) => t.userText || t.assistantText);
}

// ---- the run ---------------------------------------------------------------

export const BRIEF_SYSTEM = `You write one project brief for JARVIS's long-term memory. From the material about ONE project, write 2-4 sentences in third person, present tense: what it is, its current status, and the concrete next steps. Name people, dates, URLs and numbers that appear in the material; invent nothing; never include secrets. Output the sentences only.`;

function fallbackBrief(name: string, summary: string, hits: { source: string; title: string; text: string }[]): string {
  const parts = [summary ? summary : `${name} is an active project.`];
  const recent = hits.slice(0, 3).map((h) => `${h.title} (${h.source}): ${snippet(h.text, 140)}`);
  if (recent.length) parts.push(`Recent material: ${recent.join("; ")}`);
  return snippet(parts.join(" "), 900);
}

async function writeProjectBriefs(provider: Provider | null, opts: { now: number; max: number; signal?: AbortSignal }): Promise<{ written: number; entities: number }> {
  const active = mk2.listEntities({ kind: "project", limit: 200 }).filter((e) => opts.now - e.updatedAt <= ACTIVE_ENTITY_MS);
  let written = 0;
  for (const e of active.slice(0, opts.max)) {
    if (opts.signal?.aborted) break;
    const subject = `${e.name}${BRIEF_SUBJECT_SUFFIX}`;
    let hits: Awaited<ReturnType<typeof hybridSearch>> = [];
    try {
      hits = await hybridSearch([e.name, ...e.aliases.slice(0, 2)].join(" "), { limit: 6 });
    } catch {
      /* search is optional material */
    }
    const memories = mk2.searchMemories(e.name, { limit: 6 }).map((h) => h.memory).filter((m) => m.subject !== subject);
    let brief: string | null = null;
    if (provider && isProviderReady(provider)) {
      const material = [
        `Project: ${e.name}${e.aliases.length ? ` (aka ${e.aliases.join(", ")})` : ""}`,
        e.summary ? `Known summary: ${e.summary}` : null,
        memories.length ? `Memories:\n${memories.map((m) => `- [${m.kind}] ${m.subject}: ${m.content}`).join("\n")}` : null,
        hits.length ? `Knowledge:\n${hits.map((h) => `- [${h.source}] ${h.title}: ${snippet(h.text, 500)}`).join("\n")}` : null,
      ]
        .filter(Boolean)
        .join("\n\n");
      try {
        const r = await provider.complete({ model: getFastModel(), system: BRIEF_SYSTEM, prompt: `${material}\n\nWrite the brief now.`, maxTokens: 400, signal: opts.signal });
        brief = (r.text ?? "").trim().replace(/^```[\s\S]*?\n|```$/g, "").trim() || null;
      } catch (err) {
        hostLog(SCOPE, "debug", `brief for ${e.name} failed; using fallback`, { error: (err as Error)?.message ?? String(err) });
      }
    }
    if (!brief) brief = fallbackBrief(e.name, e.summary, hits);
    if (!brief) continue;
    // rememberMemory never replaces a pinned row's content, so a pinned brief stays as the user left it.
    mk2.rememberMemory({ kind: "project", subject, content: brief.slice(0, 2000), confidence: 0.75, source: "system", sourceRef: "dream" }, { threshold: 0.95 });
    written++;
  }
  return { written, entities: active.length };
}

export interface DreamOptions {
  provider?: Provider | null;
  now?: number;
  /** Look-back window start (default: last dream, else 24h). */
  since?: number;
  /** Also run the cheap sources' ingest first (default true outside tests). */
  ingest?: boolean;
  signal?: AbortSignal;
  reason?: string;
}

let inFlight: Promise<mk2.DreamRunRow> | null = null;
export const isDreaming = () => inFlight !== null;

/** One dream. Concurrent calls share the in-flight run. Never throws; errors land in the run's notes. */
export function runDream(opts: DreamOptions = {}): Promise<mk2.DreamRunRow> {
  if (inFlight) return inFlight;
  inFlight = dream(opts).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function dream(opts: DreamOptions): Promise<mk2.DreamRunRow> {
  const now = opts.now ?? Date.now();
  const since = opts.since ?? getLastDreamAt() ?? now - 24 * 60 * 60_000;
  /** Upper bound of the look-back window: the wall clock plus slack for appendMessages' strictly-increasing stamps, so nothing written up to the call is skipped. */
  const until = Math.max(now, Date.now()) + 5_000;
  const run = mk2.createDreamRun(now);
  const t0 = Date.now();
  const stats: DreamStats = {
    conversationsRead: 0,
    turnsRead: 0,
    eventsRead: 0,
    factsInserted: 0,
    factsMerged: 0,
    memoriesMerged: 0,
    memoriesDecayed: 0,
    memoriesArchived: 0,
    profileRefreshed: false,
    briefsWritten: 0,
    entitiesTouched: 0,
    provider: null,
    durationMs: 0,
  };
  const notes: string[] = [];
  const provider = opts.provider !== undefined ? opts.provider : await readyProvider("dreaming");
  stats.provider = provider && isProviderReady(provider) ? provider.id : null;

  // 0. Fresh material for the cheap sources (memories mirror, conversations, CRM …).
  if (opts.ingest !== false) {
    try {
      await runIngest({ cheapOnly: true, incremental: true, postProcess: false, signal: opts.signal });
      await embedPending();
    } catch (e) {
      notes.push(`ingest: ${(e as Error)?.message ?? String(e)}`);
    }
  }

  // 1. Conversations → durable memories (the memory extractor + its dedupe).
  try {
    const msgs = mk2.listMessagesBetween({ since, until, excludeConversationIds: [PULSE_CONVERSATION_ID], limit: 5000 });
    const byConv = new Map<string, { role: string; text: string }[]>();
    for (const m of msgs) {
      const list = byConv.get(m.conversationId) ?? [];
      list.push({ role: m.role, text: m.text });
      byConv.set(m.conversationId, list);
    }
    stats.conversationsRead = byConv.size;
    for (const [cid, list] of byConv) {
      if (opts.signal?.aborted) break;
      const turns = pairTurns(cid, list);
      stats.turnsRead += turns.length;
      if (!turns.length) continue;
      const r = await extractFromTurn(turns, { provider: provider ?? null, signal: opts.signal });
      stats.factsInserted += r.inserted.length;
      stats.factsMerged += r.merged.length;
    }
  } catch (e) {
    notes.push(`conversations: ${(e as Error)?.message ?? String(e)}`);
  }

  // 2. Events of the day → facts (one compact extractor call).
  try {
    const events = mk2.listEvents({ since, limit: 200 }).filter((e) => e.at <= until);
    stats.eventsRead = events.length;
    if (events.length && provider && isProviderReady(provider)) {
      const lines = events.map((e) => `- ${new Date(e.at).toISOString()} [${e.type}] ${e.title}${e.data ? ` ${JSON.stringify(e.data).slice(0, 200)}` : ""}`).join("\n");
      const r = await provider.complete({
        model: getFastModel(),
        system:
          "You read a day of events JARVIS observed (calendar, mail, jobs, system) and return durable facts worth remembering about the user's world as {\"facts\":[{kind,subject,content,confidence,durable}]}. Kinds: fact|preference|person|project|event|routine. Only dated/upcoming items and clear project or people facts; nothing transient; nothing about the assistant; return {\"facts\":[]} when nothing qualifies.",
        prompt: `Events (${events.length}):\n${lines.slice(0, 12_000)}\n\nReturn the JSON object now.`,
        maxTokens: 900,
        signal: opts.signal,
      });
      const applied = applyCandidates(parseExtractorOutput(r), { source: "system", sourceRef: "dream:events" });
      stats.factsInserted += applied.inserted.length;
      stats.factsMerged += applied.merged.length;
    }
  } catch (e) {
    notes.push(`events: ${(e as Error)?.message ?? String(e)}`);
  }

  // 3. Merge near-duplicates (archive the loser, never a pinned/user row).
  try {
    const all = mk2.listMemories({ limit: 5000 });
    for (const p of planMerges(all)) {
      if (p.keep.confidence < p.drop.confidence) mk2.updateMemory(p.keep.id, { confidence: p.drop.confidence });
      mk2.archiveMemory(p.drop.id, true);
      stats.memoriesMerged++;
    }
  } catch (e) {
    notes.push(`merge: ${(e as Error)?.message ?? String(e)}`);
  }

  // 4. Decay stale, unused, unprotected memories; archive the faded ones.
  try {
    const candidates = mk2.listDecayCandidates({ unusedForMs: DECAY_AFTER_MS, now });
    for (const d of planDecay(candidates, now)) {
      mk2.updateMemory(d.memory.id, { confidence: d.confidence, ...(d.archive ? { archived: true } : {}) });
      stats.memoriesDecayed++;
      if (d.archive) stats.memoriesArchived++;
    }
  } catch (e) {
    notes.push(`decay: ${(e as Error)?.message ?? String(e)}`);
  }

  // 5. Project briefs — one `project` memory per active project entity.
  try {
    const b = await writeProjectBriefs(provider ?? null, { now, max: MAX_BRIEFS, signal: opts.signal });
    stats.briefsWritten = b.written;
    stats.entitiesTouched = b.entities;
  } catch (e) {
    notes.push(`briefs: ${(e as Error)?.message ?? String(e)}`);
  }

  // 6. Profile refresh (a hand-written profile is left alone by regenerateProfile; a
  // model-written one is refreshed automatically at most once per 24 h).
  if (isProfileThrottled()) {
    notes.push("profile: not refreshed (regenerated less than 24 h ago)");
  } else {
    try {
      await regenerateProfile({ reason: opts.reason ?? "dream", provider: provider ?? null, allowFallback: false, signal: opts.signal });
      stats.profileRefreshed = true;
    } catch (e) {
      notes.push(`profile: ${(e as Error)?.message ?? String(e)}`);
    }
  }

  stats.durationMs = Date.now() - t0;
  setLastDreamAt(now);
  const finished = mk2.finishDreamRun(run.id, stats as unknown as Record<string, unknown>, notes.length ? notes.join("\n") : null) ?? run;
  hostLog(SCOPE, "info", `dream finished in ${stats.durationMs}ms`, {
    facts: stats.factsInserted,
    merged: stats.memoriesMerged,
    decayed: stats.memoriesDecayed,
    briefs: stats.briefsWritten,
    provider: stats.provider,
    notes: notes.length,
  });
  return finished;
}
