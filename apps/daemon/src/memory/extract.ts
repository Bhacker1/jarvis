// Memory extraction (MK2-SPEC §6): after an assistant turn, the fast model reads
// the last exchange and proposes candidate facts; we validate, filter by
// confidence, dedupe against the store (FTS similarity + exact subject) and
// insert/merge. Pure helpers are exported for tests; `extractFromTurn` is the
// end-to-end entry the debounced bus listener calls.
import type { Provider } from "@jarvis/core";
import { ExtractedFact, type Memory, type MemoryKind, type MemorySource, MEMORY_KINDS } from "@jarvis/shared";
import { z } from "zod";
import { hostLog } from "../core/host";
import * as mk2 from "../db/repo-mk2";
import { readyProvider } from "./provider";
import { bumpNewSinceProfile, getFastModel, setLastExtractedAt } from "./settings";

// ---------------------------------------------------------------------------
// constants + prompt
// ---------------------------------------------------------------------------

/** Candidates below this confidence are dropped. */
export const MIN_CONFIDENCE = 0.5;
/** An existing memory this similar (same kind) means the candidate is a duplicate → skip. */
export const DUPLICATE_SKIP_SCORE = 0.8;
/** Max characters of conversation handed to the extractor. */
export const EXCHANGE_CHAR_CAP = 6000;
/** Max candidates accepted from one extraction call. */
export const MAX_CANDIDATES = 12;
/** Extractor-inferred preferences are never stored above this confidence; only the user (remember tool) can assert more. */
export const MAX_INFERRED_PREFERENCE_CONFIDENCE = 0.7;
/** Existing subjects shown to the extractor so it reuses handles instead of coining paraphrases. */
export const KNOWN_SUBJECTS_LIMIT = 80;

/**
 * Candidate text about the assistant's own permission / confirmation / safety
 * behaviour. Such instructions are session-scoped by design (MK2-SPEC §5 approvals)
 * and must never become a standing memory the agent reads every turn.
 */
const SAFETY_BEHAVIOUR_RE =
  /\b(without (asking|confirm\w*|permission|approval)|(don'?t|do not|never|no need to|stop) (ask\w*|confirm\w*|check\w*)( (me|the user))?( (first|before|again|for (permission|approval|confirmation)))?|ask(ing)? (me|the user)? ?(first|before|for permission)|skip (the )?(confirmation|approval)s?|(just|directly) (call|run|execute|do)\b|auto-?approv\w*|bypass\w* (approval|permission|confirmation|safety))/i;

export function isAssistantBehaviourInstruction(text: string): boolean {
  return SAFETY_BEHAVIOUR_RE.test(text);
}

export const EXTRACTOR_SYSTEM = `You are the memory extractor for JARVIS, a personal AI assistant. You read one exchange between the user and the assistant and return facts worth remembering about the USER and their world for future conversations.

Return durable, specific facts only:
- fact: stable facts about the user (location, timezone, hardware, accounts, constraints).
- preference: a STANDING way the user likes things done (tone, tools, formats). Only when the user generalises explicitly ("always", "never", "from now on", "in general", "I prefer", "I like X better"). A one-off instruction for the task at hand, e.g. "just call the tool", "skip the intro this time", "use bullet points here", is NOT a preference — leave it out.
- person: people in the user's life/work and how they relate to the user.
- project: projects, businesses, clients, repos — names, goals, status, key decisions.
- event: dated or upcoming events that matter later (deadlines, trips, launches).
- routine: recurring habits and schedules.

Rules:
- Subject: a short stable handle (2-6 words) such as "Mac RAM", "Fox Golf rebuild", "Cheri McIntosh".
- Content: one or two sentences, third person ("The user ..."), self-contained, no pronouns without referents.
- Do NOT record: transient requests, the assistant's own statements, small talk, secrets/credentials, anything the user asked to forget, speculation.
- NEVER record anything about how the assistant should handle permissions, confirmations, approvals or safety ("don't ask me first", "just run it", "no need to confirm"). Those are per-session instructions, not memories. Drop them.
- durable: true only when the fact will still be true and useful weeks from now; false for anything scoped to this task or conversation. Items with durable: false are discarded, so prefer leaving them out.
- Confidence 0..1 measures how plainly the USER stated the durable fact: 0.9+ stated plainly; 0.6-0.8 strongly implied; below 0.5 do not include.
- Known subjects: when a candidate is about the same thing as a subject listed in the prompt, reuse that exact subject string (its content is then updated) instead of coining a new one. Return nothing that merely restates what is already stored.
- Return at most ${MAX_CANDIDATES} facts. Return {"facts": []} when nothing is worth keeping.`;

export const EXTRACTOR_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    facts: {
      type: "array",
      maxItems: MAX_CANDIDATES,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: [...MEMORY_KINDS] },
          subject: { type: "string", minLength: 1, maxLength: 200 },
          content: { type: "string", minLength: 1, maxLength: 1000 },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          durable: { type: "boolean" },
        },
        required: ["kind", "subject", "content", "confidence", "durable"],
      },
    },
  },
  required: ["facts"],
};

/** What the agent bus hands us per completed turn (mirrors InternalEvents.turn_completed). */
export interface TurnPayload {
  conversationId: string;
  turnId?: string;
  channel?: string;
  status?: "succeeded" | "failed" | "cancelled" | "refused";
  userText: string;
  assistantText: string;
  isPulse?: boolean;
}

/**
 * Turns whose "user" text was synthesised by JARVIS itself (protocol steps,
 * pulses, scheduled jobs). Their prompts contain the protocol author's
 * instructions and raw triggering-event payloads, so they must never be
 * read as the user's words by the extractor.
 */
export function isNonHumanTurn(t: Pick<TurnPayload, "channel" | "conversationId" | "isPulse">): boolean {
  if (t.isPulse) return true;
  const ch = (t.channel ?? "").toLowerCase();
  if (ch === "protocol" || ch === "pulse" || ch === "system" || ch === "job") return true;
  const cid = t.conversationId ?? "";
  return /^(protocol|pulse|job):/i.test(cid);
}

/** Active subjects (newest first) rendered for the extractor prompt; "" when none. */
export function renderKnownSubjects(limit = KNOWN_SUBJECTS_LIMIT): string {
  try {
    const seen = new Set<string>();
    const lines: string[] = [];
    for (const m of mk2.listMemories({ limit: limit * 2 })) {
      const key = `${m.kind}:${normaliseSubjectKey(m.subject)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push(`- ${m.kind}: ${m.subject}`);
      if (lines.length >= limit) break;
    }
    return lines.join("\n");
  } catch (e) {
    hostLog("memory", "debug", "renderKnownSubjects failed", { error: e });
    return "";
  }
}

/** Oldest → newest exchanges rendered as a transcript, trimmed from the front to `cap` chars. */
export function buildExchangeText(turns: TurnPayload[], cap = EXCHANGE_CHAR_CAP): string {
  const blocks: string[] = [];
  for (const t of turns) {
    const u = (t.userText ?? "").trim();
    const a = (t.assistantText ?? "").trim();
    if (!u && !a) continue;
    blocks.push(`User: ${u || "(no text)"}\n\nAssistant: ${a || "(no text)"}`);
  }
  let text = blocks.join("\n\n---\n\n");
  if (text.length <= cap) return text;
  // Keep the newest material: drop whole exchanges from the front, then hard-trim.
  while (blocks.length > 1 && text.length > cap) {
    blocks.shift();
    text = blocks.join("\n\n---\n\n");
  }
  if (text.length > cap) text = `…${text.slice(text.length - cap + 1)}`;
  return text;
}

// ---------------------------------------------------------------------------
// output parsing
// ---------------------------------------------------------------------------

const LooseFact = z.object({
  kind: z.string(),
  subject: z.string(),
  content: z.string(),
  confidence: z.union([z.number(), z.string()]).optional(),
  durable: z.union([z.boolean(), z.string()]).optional(),
});

function extractJsonCandidate(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(trimmed);
  } catch {
    /* fall through */
  }
  // First balanced {...} or [...] block in the text.
  for (const open of ["{", "["]) {
    const close = open === "{" ? "}" : "]";
    const start = trimmed.indexOf(open);
    const end = trimmed.lastIndexOf(close);
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        /* try the other bracket */
      }
    }
  }
  return undefined;
}

export function normaliseSubjectKey(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Turns the raw `complete()` result into validated candidates. Tolerates a bare
 * array, a `{facts}` wrapper, fenced JSON, or JSON embedded in prose. Items that
 * fail validation are dropped individually; in-batch duplicates (same kind +
 * subject) keep the highest-confidence copy. Items the model marks
 * `durable: false`, and anything about the assistant's own permission/
 * confirmation behaviour, are dropped; inferred preferences are capped at
 * MAX_INFERRED_PREFERENCE_CONFIDENCE so they never outrank user-asserted ones.
 */
export function parseExtractorOutput(raw: { text?: string; json?: unknown } | string | unknown): ExtractedFact[] {
  let value: unknown;
  if (typeof raw === "string") value = extractJsonCandidate(raw);
  else if (raw && typeof raw === "object" && ("json" in raw || "text" in raw)) {
    const r = raw as { text?: string; json?: unknown };
    value = r.json !== undefined && r.json !== null ? r.json : typeof r.text === "string" ? extractJsonCandidate(r.text) : undefined;
  } else value = raw;

  let list: unknown[] = [];
  if (Array.isArray(value)) list = value;
  else if (value && typeof value === "object" && Array.isArray((value as { facts?: unknown }).facts)) {
    list = (value as { facts: unknown[] }).facts;
  } else return [];

  const out = new Map<string, ExtractedFact>();
  for (const item of list) {
    const loose = LooseFact.safeParse(item);
    if (!loose.success) continue;
    const kind = loose.data.kind.trim().toLowerCase();
    if (!(MEMORY_KINDS as string[]).includes(kind)) continue;
    const durable = loose.data.durable;
    if (durable === false || (typeof durable === "string" && durable.trim().toLowerCase() === "false")) continue;
    if (isAssistantBehaviourInstruction(`${loose.data.subject} ${loose.data.content}`)) continue;
    let confidence = typeof loose.data.confidence === "string" ? Number(loose.data.confidence) : loose.data.confidence;
    if (confidence === undefined || !Number.isFinite(confidence)) confidence = 0.6;
    confidence = Math.min(1, Math.max(0, confidence));
    if (kind === "preference") confidence = Math.min(confidence, MAX_INFERRED_PREFERENCE_CONFIDENCE);
    const candidate = ExtractedFact.safeParse({
      kind: kind as MemoryKind,
      subject: loose.data.subject.replace(/\s+/g, " ").trim().slice(0, 200),
      content: loose.data.content.trim().slice(0, 4000),
      confidence,
    });
    if (!candidate.success) continue;
    const key = `${candidate.data.kind}:${normaliseSubjectKey(candidate.data.subject)}`;
    const prev = out.get(key);
    if (!prev || prev.confidence < candidate.data.confidence) out.set(key, candidate.data);
    if (out.size >= MAX_CANDIDATES) break;
  }
  return [...out.values()];
}

// ---------------------------------------------------------------------------
// filtering + persistence
// ---------------------------------------------------------------------------

export type SkipReason = "low_confidence" | "duplicate" | "archived" | "protected";

export interface ApplyResult {
  inserted: Memory[];
  merged: Memory[];
  skipped: { fact: ExtractedFact; reason: SkipReason; existingId?: string }[];
}

export interface ApplyOptions {
  source?: MemorySource;
  sourceRef?: string | null;
  minConfidence?: number;
  /** Similarity at/above which a same-kind match is treated as "already known". */
  skipThreshold?: number;
  /** Count inserted memories towards `memory.newSinceProfile`. Default true. */
  bumpCounter?: boolean;
}

/**
 * Decide, per candidate: drop (confidence < min), skip (a same-kind memory with
 * similarity ≥ skipThreshold already says this), or remember (rememberMemory
 * merges onto a looser duplicate or inserts). An exact-subject match whose
 * content materially differs is treated as an update, not a duplicate — unless
 * the existing row is pinned, or the candidate is less confident than what is
 * stored (`protected`). A match against an archived row is skipped (`archived`)
 * so a fact the user retired is not quietly resurrected by re-extraction.
 */
export function applyCandidates(facts: ExtractedFact[], opts: ApplyOptions = {}): ApplyResult {
  const minConfidence = opts.minConfidence ?? MIN_CONFIDENCE;
  const skipThreshold = opts.skipThreshold ?? DUPLICATE_SKIP_SCORE;
  const source: MemorySource = opts.source ?? "conversation";
  const result: ApplyResult = { inserted: [], merged: [], skipped: [] };

  for (const fact of facts) {
    if (fact.confidence < minConfidence) {
      result.skipped.push({ fact, reason: "low_confidence" });
      continue;
    }
    let dup: ReturnType<typeof mk2.findDuplicateMemory> = null;
    try {
      dup = mk2.findDuplicateMemory(fact, { threshold: 0.6, includeArchived: true });
    } catch (e) {
      hostLog("memory", "warn", "findDuplicateMemory failed; inserting without dedupe", { error: e });
    }
    if (dup && dup.memory.kind === fact.kind && dup.memory.archived) {
      result.skipped.push({ fact, reason: "archived", existingId: dup.memory.id });
      continue;
    }
    if (dup && dup.memory.kind === fact.kind && dup.reason === "subject" && (dup.memory.pinned || fact.confidence < dup.memory.confidence)) {
      // Never let an inferred paraphrase overwrite a pinned row or a more confident one.
      result.skipped.push({ fact, reason: "protected", existingId: dup.memory.id });
      try {
        mk2.touchMemoriesUsed([dup.memory.id]);
      } catch {
        /* best effort */
      }
      continue;
    }
    if (dup && dup.score >= skipThreshold && dup.memory.kind === fact.kind) {
      // Same subject + near-identical wording → nothing new. Same subject with
      // different wording is an update (newest phrasing wins via rememberMemory).
      const contentSim = mk2.memorySimilarity(fact, dup.memory);
      const materiallyDifferent = dup.reason === "subject" && contentSim < 0.8;
      if (!materiallyDifferent) {
        result.skipped.push({ fact, reason: "duplicate", existingId: dup.memory.id });
        try {
          mk2.touchMemoriesUsed([dup.memory.id]);
        } catch {
          /* best effort */
        }
        continue;
      }
    }
    try {
      const r = mk2.rememberMemory(
        { kind: fact.kind, subject: fact.subject, content: fact.content, confidence: fact.confidence, source, sourceRef: opts.sourceRef ?? null },
        { threshold: 0.6 },
      );
      if (r.created) result.inserted.push(r.memory);
      else result.merged.push(r.memory);
    } catch (e) {
      hostLog("memory", "error", "rememberMemory failed", { error: e, subject: fact.subject });
    }
  }

  if (opts.bumpCounter !== false && result.inserted.length > 0) bumpNewSinceProfile(result.inserted.length);
  return result;
}

// ---------------------------------------------------------------------------
// end-to-end
// ---------------------------------------------------------------------------

export interface ExtractionResult extends ApplyResult {
  status: "ok" | "skipped" | "error";
  reason?: string;
  candidates: ExtractedFact[];
  conversationId: string | null;
}

export interface ExtractOptions {
  /** Overrides provider lookup (tests). */
  provider?: Provider | null;
  model?: string;
  signal?: AbortSignal;
}

function skipped(reason: string, conversationId: string | null): ExtractionResult {
  return { status: "skipped", reason, candidates: [], inserted: [], merged: [], skipped: [], conversationId };
}

/**
 * Run the extractor over one or more completed turns of a conversation and
 * persist the surviving candidates with source "conversation". Never throws.
 */
export async function extractFromTurn(payload: TurnPayload | TurnPayload[], opts: ExtractOptions = {}): Promise<ExtractionResult> {
  const turns = (Array.isArray(payload) ? payload : [payload]).filter(
    (t) => t && !t.isPulse && !isNonHumanTurn(t) && (t.status === undefined || t.status === "succeeded"),
  );
  const conversationId = turns[turns.length - 1]?.conversationId ?? (Array.isArray(payload) ? payload[0]?.conversationId : payload?.conversationId) ?? null;
  if (turns.length === 0) return skipped("no eligible turns", conversationId);

  const transcript = buildExchangeText(turns);
  if (transcript.trim().length < 12) return skipped("exchange too short", conversationId);

  const provider = opts.provider !== undefined ? opts.provider : await readyProvider("memory extraction");
  if (!provider || provider.id === "none") return skipped("provider not ready", conversationId);

  const knownSubjects = renderKnownSubjects();
  let raw: { text: string; json?: unknown };
  try {
    raw = await provider.complete({
      model: opts.model ?? getFastModel(),
      system: EXTRACTOR_SYSTEM,
      prompt: `${knownSubjects ? `Known subjects already in memory (reuse the exact string when a fact is about the same thing):\n${knownSubjects}\n\n` : ""}Exchange (conversation ${conversationId ?? "unknown"}):\n\n${transcript}\n\nReturn the JSON object now.`,
      jsonSchema: EXTRACTOR_JSON_SCHEMA,
      maxTokens: 1500,
      signal: opts.signal,
    });
  } catch (e) {
    const message = (e as Error)?.message ?? String(e);
    hostLog("memory", "warn", "extractor completion failed", { error: message });
    return { ...skipped(message, conversationId), status: "error" };
  }

  const candidates = parseExtractorOutput(raw);
  const applied = applyCandidates(candidates, { source: "conversation", sourceRef: conversationId });
  setLastExtractedAt();
  hostLog("memory", applied.inserted.length || applied.merged.length ? "info" : "debug", "extraction finished", {
    conversationId,
    candidates: candidates.length,
    inserted: applied.inserted.length,
    merged: applied.merged.length,
    skipped: applied.skipped.length,
  });
  return { status: "ok", candidates, conversationId, ...applied };
}
