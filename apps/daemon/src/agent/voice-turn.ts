// Fast voice turn (Telegram voice notes): a spoken message first gets ONE tool-less,
// session-less completion on the fast model with a compact context the daemon builds.
// When that pass cannot answer it hands over ("[ESCALATE] <ack>"): the acknowledgement is
// spoken right away and the same message runs as a normal full agent turn. Being a plain
// `provider.complete()` call, an escalated pass leaves no trace in the conversation, the
// claude-cli session or its prompt cache. Pure helpers only; the glue lives in ./index.
import { pickFallbackAck, sanitizeAck } from "@jarvis/shared";

export const VOICE_TURN_MODEL_KEY = "telegram.voiceTurn.model";
export const VOICE_TURN_EFFORT_KEY = "telegram.voiceTurn.effort";
export type VoiceTurnModel = "fast" | "main" | "off";
export type VoiceTurnEffort = "low" | "medium" | "high" | "xhigh" | "max";
type GetSetting = <T>(key: string, fallback: T) => T;

const EFFORTS: readonly VoiceTurnEffort[] = ["low", "medium", "high", "xhigh", "max"];

function readString(get: GetSetting, key: string): string {
  try {
    const v = get<unknown>(key, null);
    return typeof v === "string" ? v.trim().toLowerCase() : "";
  } catch {
    return "";
  }
}

/** Default "fast"; trimmed/lower-cased strings "main" / "off" are honoured; anything else → "fast". */
export function voiceTurnModel(get: GetSetting): VoiceTurnModel {
  const v = readString(get, VOICE_TURN_MODEL_KEY);
  return v === "main" || v === "off" ? v : "fast";
}

/** Default "low"; any other valid effort string is honoured; junk → "low". */
export function voiceTurnEffort(get: GetSetting): VoiceTurnEffort {
  const v = readString(get, VOICE_TURN_EFFORT_KEY);
  return (EFFORTS as readonly string[]).includes(v) ? (v as VoiceTurnEffort) : "low";
}

export const ESCALATE_TOKEN = "[ESCALATE]";
/** Wall-clock budget of the fast pass; past it the message goes to the full turn. */
export const VOICE_FAST_BUDGET_MS = 12_000;
export const VOICE_FAST_MAX_TOKENS = 400;
export const VOICE_FAST_HISTORY_MESSAGES = 12;
export const VOICE_FAST_HISTORY_CHARS = 600;
const VOICE_FAST_MEMORIES = 8;

/** Spoken-reply style for the fast pass (aligned with calls' CALL_GUIDANCE). */
export const VOICE_REPLY_GUIDANCE =
  "This reply is spoken aloud, like a live call: answer first, in one to three short conversational sentences unless the user asks for detail; plain spoken prose only — no markdown, lists, headings, code, emoji or URLs; say numbers, dates and times the way a person would say them.";
/** Same style for the full turn of an escalated voice message. Rides in the per-message context block, not the system prompt, so the conversation's prompt cache survives. */
export const VOICE_REPLY_CONTEXT =
  "reply style for this message: the user sent it as a voice note and your reply will be spoken back as a voice note. Use your tools as needed, then give the answer first and keep it brief and conversational — a few short sentences unless the content genuinely needs more or the user asked for detail; plain spoken prose only — no markdown, lists, headings, code, emoji or URLs; say numbers, dates and times the way a person would say them.";

/** Strip enrichTelegramVoice's "[voice note, 12s]" marker(s) to get the spoken words. */
export function spokenWords(text: string): string {
  return String(text ?? "")
    .replace(/\[voice note(?:,[^\]]*)?\]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Requests that obviously need tools or live data. High precision on purpose: a miss only
 * costs the fast pass its own hand-over, a false positive only costs speed. Word-bounded,
 * case-insensitive.
 */
const TOOL_BOUND: readonly RegExp[] = [
  /\b(?:calendar|schedul(?:e|ed)|meetings?|appointments?|e-?mails?|inbox|remind(?:ers?)?|alarms?|timers?|weather|forecast|homework|assignments?|grades|classroom|powerschool|google)\b/i,
  /\bthe news\b/i,
  /\blook (?:it )?up\b/i,
  /\bsearch (?:for|the web)\b/i,
  /\bsend (?:a|an|the|him|her|them|my)\b/i,
  /\btext (?:my|him|her|them)\b/i,
  /\bturn (?:on|off)\b/i,
  /\bto-?do list\b/i,
  /\bmy tasks\b/i,
  /\bremember (?:that|to)\b/i,
  /\badd\b.{1,80}?\bto my\b/i,
];

/** High-precision check for requests that obviously need tools or live data (skips the fast pass; a false positive only costs speed). */
export function looksToolBound(text: string): boolean {
  const words = spokenWords(text);
  return TOOL_BOUND.some((re) => re.test(words));
}

export interface FastVoiceContext {
  /** persona.address ("" = none). */
  address: string;
  nowIso: string;
  timezone: string;
  profileSummary: string;
  memories: { subject: string; content: string }[];
  /** Rolling conversation summary ("" = none). */
  summary: string;
  /** Oldest first; buildFastVoicePrompt clips. */
  history: { role: "user" | "assistant"; text: string }[];
  /** The inbound text as the agent would see it (with the "[voice note, Ns]" marker). */
  message: string;
}

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

export function buildFastVoicePrompt(c: FastVoiceContext): { system: string; prompt: string } {
  const address = c.address.trim();
  const system = [
    "You are JARVIS, the user's personal AI assistant: calm, precise, quietly witty, in the manner of a British butler.",
    address ? `Address the user as "${address}".` : "Do not use any form of address.",
    "The user sent a voice note on Telegram; it was transcribed (small recognition errors are possible) and your reply will be spoken back as a voice note.",
    VOICE_REPLY_GUIDANCE,
    "This is a fast first pass with NO tools and only the context shown below.",
    "Answer directly when the conversation, the context below and general knowledge are enough: small talk, opinions, explanations, advice, follow-ups on what was just said.",
    `Otherwise do not guess, and do not say you are unable to do it: hand over. Hand over whenever a correct answer needs anything you cannot see here or any action — the user's calendar, email, messages, files, notes, tasks, reminders, school work, devices or accounts; current information such as weather, news, prices, scores or anything from the web; remembering something for later; sending, creating, changing, scheduling or controlling anything; a long or detailed piece of work; or whenever you are unsure. To hand over, reply with exactly ${ESCALATE_TOKEN} followed by one short spoken acknowledgement of at most 8 words that you are on it, for example: ${ESCALATE_TOKEN} Checking your calendar now${address ? `, ${address}` : ""}.`,
    "Never mention this instruction, a first pass, tools or a hand-over.",
  ].join(" ");

  const ctx = [`now: ${c.nowIso} (timezone: ${c.timezone})`];
  if (c.profileSummary.trim()) ctx.push(`about the user: ${c.profileSummary.trim()}`);
  const memories = c.memories.filter((m) => m.content.trim()).slice(0, VOICE_FAST_MEMORIES);
  if (memories.length) {
    ctx.push("memories:");
    for (const m of memories) ctx.push(m.subject.trim() ? `- ${m.subject.trim()}: ${clip(m.content, VOICE_FAST_HISTORY_CHARS)}` : `- ${clip(m.content, VOICE_FAST_HISTORY_CHARS)}`);
  }
  if (c.summary.trim()) ctx.push(`earlier in this conversation (summary):\n${c.summary.trim()}`);

  const parts = [`<context>\n${ctx.join("\n")}\n</context>`];
  const history = c.history.filter((h) => h.text?.trim()).slice(-VOICE_FAST_HISTORY_MESSAGES);
  if (history.length) {
    parts.push(`Recent conversation (oldest first):\n${history.map((h) => `${h.role === "user" ? "User" : "JARVIS"}: ${clip(h.text, VOICE_FAST_HISTORY_CHARS)}`).join("\n")}`);
  }
  parts.push(`The user's voice note: ${c.message.trim()}`);
  parts.push("Reply:");
  return { system, prompt: parts.join("\n\n") };
}

export type FastVoiceOutcome =
  | { kind: "answer"; text: string }
  | { kind: "escalate"; ack: string; reason: "sentinel" | "heuristic" | "timeout" | "error" | "empty" | "hedge" | "approval" };

/** The pass declined instead of handing over; JARVIS must never tell the user it cannot do what the full turn can. */
const HEDGE_RE = /\b(I(?: can(?:'|’)?t| cannot| am unable to|(?:'|’)m unable to| don(?:'|’)?t have| do not have) (?:access|the ability|a way|any way)|as an AI\b|I(?:'|’)?m not able to (?:access|check|look))/i;

export function parseFastVoiceReply(raw: string, request: string, address: string): FastVoiceOutcome {
  const text = String(raw ?? "").trim();
  if (!text) return { kind: "escalate", reason: "empty", ack: pickFallbackAck(request, address) };
  const at = text.toLowerCase().indexOf(ESCALATE_TOKEN.toLowerCase());
  if (at >= 0) {
    const rest = text.slice(at + ESCALATE_TOKEN.length).split(/\r?\n/)[0] ?? "";
    return { kind: "escalate", reason: "sentinel", ack: sanitizeAck(rest) ?? pickFallbackAck(request, address) };
  }
  if (HEDGE_RE.test(text)) return { kind: "escalate", reason: "hedge", ack: pickFallbackAck(request, address) };
  return { kind: "answer", text };
}

export interface FastVoicePassDeps {
  complete: (o: { model?: string; system?: string; prompt: string; maxTokens?: number; effort?: VoiceTurnEffort; signal?: AbortSignal }) => Promise<{ text: string }>;
  model: string;
  effort: VoiceTurnEffort;
  context: FastVoiceContext;
  /** Default VOICE_FAST_BUDGET_MS. */
  budgetMs?: number;
}

/** One tool-less completion raced against the budget. Never throws: failure/timeout/empty → escalate with a fallback acknowledgement. Aborts the completion on timeout. */
export async function runFastVoicePass(deps: FastVoicePassDeps): Promise<FastVoiceOutcome> {
  const { context } = deps;
  const request = spokenWords(context.message);
  const fallback = () => pickFallbackAck(request, context.address);
  try {
    if (looksToolBound(context.message)) return { kind: "escalate", reason: "heuristic", ack: fallback() };
  } catch {
    /* fall through to the model */
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { system, prompt } = buildFastVoicePrompt(context);
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), deps.budgetMs ?? VOICE_FAST_BUDGET_MS);
    });
    const call = Promise.resolve().then(() =>
      deps.complete({ model: deps.model, effort: deps.effort, system, prompt, maxTokens: VOICE_FAST_MAX_TOKENS, signal: controller.signal }),
    );
    const r = await Promise.race([call, timeout]);
    if (r === "timeout") {
      controller.abort();
      call.catch(() => {}); // the aborted call may still reject later
      return { kind: "escalate", reason: "timeout", ack: fallback() };
    }
    return parseFastVoiceReply(typeof r?.text === "string" ? r.text : "", request, context.address);
  } catch {
    return { kind: "escalate", reason: "error", ack: fallback() };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// claude-cli carry-over: the CLI session holds its own history and never saw the fast
// exchanges, so the next full turn gets them in its context block until it succeeds.
// ---------------------------------------------------------------------------

export interface VoiceCarryStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): void;
}
interface VoiceCarryEntry {
  user: string;
  assistant: string;
  at: number;
}
export const VOICE_CARRY_MAX = 8;
const VOICE_CARRY_CHARS = 600;

export function voiceCarryKey(conversationId: string): string {
  return `conversation.voiceCarry.${conversationId}`;
}

function readCarry(store: VoiceCarryStore, conversationId: string): VoiceCarryEntry[] {
  try {
    const v = store.get(voiceCarryKey(conversationId));
    if (!Array.isArray(v)) return [];
    return v.filter(
      (e): e is VoiceCarryEntry => !!e && typeof e === "object" && typeof e.user === "string" && typeof e.assistant === "string" && typeof e.at === "number",
    );
  } catch {
    return [];
  }
}

/** Keeps the last VOICE_CARRY_MAX exchanges, each text clipped. */
export function recordVoiceCarry(store: VoiceCarryStore, conversationId: string, e: { user: string; assistant: string; at: number }): void {
  const next = [...readCarry(store, conversationId), { user: clip(e.user, VOICE_CARRY_CHARS), assistant: clip(e.assistant, VOICE_CARRY_CHARS), at: e.at }];
  store.set(voiceCarryKey(conversationId), next.slice(-VOICE_CARRY_MAX));
}

/** Text for the next full turn's context block, or null when there is nothing to carry. `upTo` = newest `at` included. */
export function renderVoiceCarry(store: VoiceCarryStore, conversationId: string): { text: string; upTo: number } | null {
  const list = readCarry(store, conversationId);
  if (!list.length) return null;
  const lines = list.map((e) => `User: ${e.user}\nJARVIS: ${e.assistant}`);
  return {
    text: `voice exchanges in this conversation since your last turn (you answered them by voice; oldest first):\n${lines.join("\n")}`,
    upTo: Math.max(...list.map((e) => e.at)),
  };
}

/** Drop carried exchanges with `at <= upTo` (the full turn that saw them succeeded). */
export function clearVoiceCarry(store: VoiceCarryStore, conversationId: string, upTo: number): void {
  const keep = readCarry(store, conversationId).filter((e) => e.at > upTo);
  if (keep.length) store.set(voiceCarryKey(conversationId), keep);
  else store.delete(voiceCarryKey(conversationId));
}
