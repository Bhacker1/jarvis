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

export const EXTRACTOR_SYSTEM = `You are the memory extractor for JARVIS, a personal AI assistant. You read one exchange between the user and the assistant and return facts worth remembering about the USER and their world for future conversations.

Return durable, specific facts only:
- fact: stable facts about the user (location, timezone, hardware, accounts, constraints).
- preference: how the user likes things done (tone, tools, formats, "never do X").
- person: people in the user's life/work and how they relate to the user.
- project: projects, businesses, clients, repos — names, goals, status, key decisions.
- event: dated or upcoming events that matter later (deadlines, trips, launches).
- routine: recurring habits and schedules.

Rules:
- Subject: a short stable handle (2-6 words) such as "Mac RAM", "Fox Golf rebuild", "Cheri McIntosh".
- Content: one or two sentences, third person ("The user ..."), self-contained, no pronouns without referents.
- Do NOT record: transient requests, the assistant's own statements, small talk, secrets/credentials, anything the user asked to forget, speculation.
- Confidence 0..1: 0.9+ stated plainly by the user; 0.6-0.8 strongly implied; below 0.5 do not include.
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
        },
        required: ["kind", "subject", "content", "confidence"],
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
 * subject) keep the highest-confidence copy.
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
    let confidence = typeof loose.data.confidence === "string" ? Number(loose.data.confidence) : loose.data.confidence;
    if (confidence === undefined || !Number.isFinite(confidence)) confidence = 0.6;
    confidence = Math.min(1, Math.max(0, confidence));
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

export type SkipReason = "low_confidence" | "duplicate";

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
 * content materially differs is treated as an update, not a duplicate.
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
      dup = mk2.findDuplicateMemory(fact, { threshold: 0.6 });
    } catch (e) {
      hostLog("memory", "warn", "findDuplicateMemory failed; inserting without dedupe", { error: e });
    }
    if (dup && dup.score >= skipThreshold && dup.memory.kind === fact.kind) {
      // Same subject + near-identical wording → nothing new. Same subject with
      // different wording is an update (newest phrasing wins via rememberMemory).
      const contentSim = mk2.tokenSimilarity(fact.content, dup.memory.content);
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
    (t) => t && !t.isPulse && (t.status === undefined || t.status === "succeeded"),
  );
  const conversationId = turns[turns.length - 1]?.conversationId ?? (Array.isArray(payload) ? payload[0]?.conversationId : payload?.conversationId) ?? null;
  if (turns.length === 0) return skipped("no eligible turns", conversationId);

  const transcript = buildExchangeText(turns);
  if (transcript.trim().length < 12) return skipped("exchange too short", conversationId);

  const provider = opts.provider !== undefined ? opts.provider : await readyProvider("memory extraction");
  if (!provider || provider.id === "none") return skipped("provider not ready", conversationId);

  let raw: { text: string; json?: unknown };
  try {
    raw = await provider.complete({
      model: opts.model ?? getFastModel(),
      system: EXTRACTOR_SYSTEM,
      prompt: `Exchange (conversation ${conversationId ?? "unknown"}):\n\n${transcript}\n\nReturn the JSON object now.`,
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
