// Memory module (MK2-SPEC §6). `startMemory`/`stopMemory` are called by
// mk2/boot.ts. Extraction listens on the internal bus for completed agent
// turns (debounced 20s per conversation), the profile regenerates when ≥5 new
// memories land or nightly at 03:00 local, and `buildMemoryContext` feeds the
// agent loop's TurnContext. The `memory` connector exposes the tools.
import type { InternalEvents } from "../core/bus";
import { bus } from "../core/bus";
import { hostLog, trackedSetInterval } from "../core/host";
import { KeyedDebouncer } from "./debounce";
import { extractFromTurn, isNonHumanTurn, type TurnPayload } from "./extract";
import { maybeRegenerateProfile, regenerateProfile } from "./profile";
import { getLastNightlyAt, getTimezone, setLastNightlyAt } from "./settings";

export {
  buildMemoryContext,
  rankMemoriesHybrid,
  fitToBudget,
  CONTEXT_SEARCH_LIMIT,
  CONTEXT_PINNED_LIMIT,
  CONTEXT_KNOWLEDGE_LIMIT,
  CONTEXT_MAX_CHARS,
  CONTEXT_MAX_ITEMS,
  type MemoryContext,
  type MemoryContextOptions,
  type KnowledgeSnippet,
} from "./context";
export { memoryConnector, MEMORY_GUIDANCE, formatMemoryLine, resolveMemoryRef, sourceForActor } from "./connector";
export {
  applyCandidates,
  buildExchangeText,
  extractFromTurn,
  isNonHumanTurn,
  renderKnownSubjects,
  isAssistantBehaviourInstruction,
  parseExtractorOutput,
  normaliseSubjectKey,
  EXTRACTOR_SYSTEM,
  EXTRACTOR_JSON_SCHEMA,
  MIN_CONFIDENCE,
  DUPLICATE_SKIP_SCORE,
  MAX_INFERRED_PREFERENCE_CONFIDENCE,
  EXCHANGE_CHAR_CAP,
  type ApplyOptions,
  type ApplyResult,
  type ExtractOptions,
  type ExtractionResult,
  type TurnPayload,
  type SkipReason,
} from "./extract";
export {
  regenerateProfile,
  maybeRegenerateProfile,
  getProfile,
  setProfileManually,
  profileIsDue,
  truncateProfile,
  buildFallbackProfile,
  collectProfileMaterial,
  renderMaterial,
  MemoryProviderUnavailableError,
  PROFILE_SYSTEM,
  PROFILE_REGEN_THRESHOLD,
  PROFILE_BACKOFF_MS,
  profileBackoffMs,
  type RegenerateOptions,
} from "./profile";
export { setProviderForTests, resolveProvider, isProviderReady } from "./provider";
export { KeyedDebouncer, type KeyedDebouncerOptions } from "./debounce";
export {
  getProfileText,
  getProfileUpdatedAt,
  getProfileNotes,
  appendProfileNote,
  getNewSinceProfile,
  bumpNewSinceProfile,
  getLastExtractedAt,
  getFastModel,
  MEMORY_SETTING_KEYS,
} from "./settings";

/** Quiet period per conversation before the extractor runs. */
export const EXTRACTION_DEBOUNCE_MS = 20_000;
/** How often the scheduler checks whether the nightly regeneration is due. */
export const SCHEDULER_TICK_MS = 15 * 60_000;
/** Local hour (0-23) of the nightly profile regeneration. */
export const NIGHTLY_HOUR = 3;

let debouncer: KeyedDebouncer<TurnPayload> | null = null;
let unsubscribe: (() => void) | null = null;
let stopTimer: (() => void) | null = null;
let started = false;

/** Local calendar date + hour in `tz`. Exported for the scheduler tests. */
export function localParts(nowMs: number, tz: string): { date: string; hour: number } {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hour12: false,
    }).formatToParts(new Date(nowMs));
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    const hour = Number(get("hour")) % 24; // "24" shows up for midnight in some ICU builds
    return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number.isFinite(hour) ? hour : 0 };
  } catch {
    const d = new Date(nowMs);
    return { date: d.toISOString().slice(0, 10), hour: d.getHours() };
  }
}

/** Pure: is the nightly regeneration due at `nowMs` given the last run? */
export function nightlyIsDue(nowMs: number, lastNightlyAt: number | null, tz: string, hour = NIGHTLY_HOUR): boolean {
  const now = localParts(nowMs, tz);
  if (now.hour !== hour) return false;
  if (lastNightlyAt === null) return true;
  return localParts(lastNightlyAt, tz).date !== now.date;
}

/** One scheduler tick: nightly regeneration at 03:00 local, else the counter/age check. */
export async function runScheduledCheck(nowMs = Date.now()): Promise<"nightly" | "due" | "idle"> {
  const tz = getTimezone();
  if (nightlyIsDue(nowMs, getLastNightlyAt(), tz)) {
    setLastNightlyAt(nowMs);
    try {
      await regenerateProfile({ reason: "nightly" });
      return "nightly";
    } catch (e) {
      hostLog("memory", "debug", "nightly regeneration skipped", { error: (e as Error)?.message ?? String(e) });
      return "idle";
    }
  }
  return (await maybeRegenerateProfile("scheduled check")) ? "due" : "idle";
}

/** The bus listener: filters pulse/failed turns and batches the rest per conversation. */
export function onTurnCompleted(p: InternalEvents["turn_completed"]): void {
  if (!debouncer) return;
  if (p.isPulse) return;
  if (isNonHumanTurn(p)) return; // protocol steps / jobs: the "user" text is JARVIS's own prompt
  if (p.status !== "succeeded") return;
  if (!p.conversationId) return;
  if (!(p.userText ?? "").trim() && !(p.assistantText ?? "").trim()) return;
  debouncer.push(p.conversationId, {
    conversationId: p.conversationId,
    turnId: p.turnId,
    channel: p.channel,
    status: p.status,
    userText: p.userText ?? "",
    assistantText: p.assistantText ?? "",
    isPulse: p.isPulse,
  });
}

async function flushConversation(conversationId: string, turns: TurnPayload[]): Promise<void> {
  const res = await extractFromTurn(turns);
  if (res.status === "ok" && res.inserted.length > 0) {
    await maybeRegenerateProfile(`extraction (+${res.inserted.length}) in ${conversationId}`);
  }
}

export interface StartMemoryOptions {
  debounceMs?: number;
  schedulerTickMs?: number;
}

export async function startMemory(opts: StartMemoryOptions = {}): Promise<void> {
  if (started) return;
  started = true;
  debouncer = new KeyedDebouncer<TurnPayload>({
    delayMs: opts.debounceMs ?? EXTRACTION_DEBOUNCE_MS,
    maxItems: 10,
    onFlush: flushConversation,
    onError: (key, e) => hostLog("memory", "error", `extraction flush failed for ${key}`, { error: e }),
  });
  unsubscribe = bus.on("turn_completed", onTurnCompleted);
  stopTimer = trackedSetInterval("memory", () => void runScheduledCheck(), opts.schedulerTickMs ?? SCHEDULER_TICK_MS);
  hostLog("memory", "info", "memory module started", { debounceMs: opts.debounceMs ?? EXTRACTION_DEBOUNCE_MS });
}

export async function stopMemory(): Promise<void> {
  if (!started) return;
  started = false;
  unsubscribe?.();
  unsubscribe = null;
  stopTimer?.();
  stopTimer = null;
  const d = debouncer;
  debouncer = null;
  // Pending extractions would need the provider during shutdown; drop them, wait for in-flight ones.
  await d?.stop({ flush: false });
}

/** Tests: force pending extractions to run now. */
export async function flushPendingExtractions(conversationId?: string): Promise<void> {
  await debouncer?.flush(conversationId);
}

export const isMemoryStarted = () => started;
export const pendingExtractionKeys = () => debouncer?.pendingKeys() ?? [];
