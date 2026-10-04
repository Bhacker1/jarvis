import { z } from "zod";

// Presence — "make JARVIS feel alive": instant acknowledgements, barge-in,
// wake word + ambient listening on the Mac (`/api/presence/*`, `/api/voice/ack`).
// Besides the wire shapes this module holds the small PURE pieces both the daemon
// (Swift helper transcripts) and the PWA (Web Speech transcripts) run: the wake-word
// matcher, the utterance segmenter and the speech-onset energy detector. No I/O here.

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------

export const DEFAULT_WAKE_WORD = "jarvis";
/** Channel id the Mac ears speak through (handleInbound({ channel })). */
export const EARS_CHANNEL = "mac-ears";
/** WS global event kind carrying a PresenceState on every state change. */
export const PRESENCE_GLOBAL_KIND = "presence";

export const PresenceSettings = z.object({
  /** Ambient listening on the Mac (Swift helper). Off by default: it opens the microphone. */
  enabled: z.boolean(),
  /** Word that wakes JARVIS. "jarvis" gets a fuzzy matcher for common mis-hearings. */
  wakeWord: z.string().trim().min(2).max(40).regex(/^[\p{L}\p{N}' -]+$/u, "letters, digits, spaces, apostrophes"),
  /** Play a short chime when the wake word is heard. */
  chime: z.boolean(),
  /** Barge-in also cancels the running agent turn (not just the speech). */
  bargeInCancels: z.boolean(),
});
export type PresenceSettings = z.infer<typeof PresenceSettings>;

export const PresenceSettingsUpdate = PresenceSettings.partial();
export type PresenceSettingsUpdate = z.infer<typeof PresenceSettingsUpdate>;

export const PRESENCE_DEFAULTS: PresenceSettings = {
  enabled: false,
  wakeWord: DEFAULT_WAKE_WORD,
  chime: true,
  bargeInCancels: false,
};

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

export const PermissionState = z.enum(["granted", "denied", "restricted", "undetermined", "unknown"]);
export type PermissionState = z.infer<typeof PermissionState>;

/** What the ears are doing right now. */
export const PresenceEarsState = z.enum(["off", "starting", "listening", "capturing", "thinking", "speaking", "paused", "error"]);
export type PresenceEarsState = z.infer<typeof PresenceEarsState>;

export const PresenceState = z.object({
  state: PresenceEarsState,
  /** Last transcript fragment heard (partial or final), for the UI's "hearing…" line. */
  heard: z.string().nullable(),
  /** Last full utterance that was sent to the agent. */
  lastUtterance: z.string().nullable(),
  at: z.number(),
});
export type PresenceState = z.infer<typeof PresenceState>;

export const PresenceHelperStatus = z.object({
  sourcePath: z.string(),
  binaryPath: z.string(),
  compiled: z.boolean(),
  compiling: z.boolean(),
  /** swiftc present on this machine. */
  swiftc: z.boolean(),
  error: z.string().nullable(),
});
export type PresenceHelperStatus = z.infer<typeof PresenceHelperStatus>;

export const PresenceStatus = z.object({
  settings: PresenceSettings,
  /** darwin | linux | …; ambient listening only runs on darwin. */
  platform: z.string(),
  supported: z.boolean(),
  running: z.boolean(),
  state: PresenceState,
  helper: PresenceHelperStatus,
  permissions: z.object({ microphone: PermissionState, speech: PermissionState, onDevice: z.boolean().nullable() }),
  /** Human steps to get listening working (empty when everything is in order). */
  instructions: z.array(z.string()),
  /** Last helper-level error, if any. */
  error: z.string().nullable(),
  /** Mic level 0..1 (RMS) from the latest helper sample, when running. */
  level: z.number().nullable(),
});
export type PresenceStatus = z.infer<typeof PresenceStatus>;

/** POST /api/presence/test — speaks "Listening, sir." then samples mic levels for ~3 s. */
export const PresenceTestResult = z.object({
  ok: z.boolean(),
  spoke: z.boolean(),
  /** RMS samples (0..1) collected during the window, in order. */
  levels: z.array(z.number()),
  peak: z.number(),
  /** Whether a speech onset was detected during the window. */
  heardSpeech: z.boolean(),
  transcript: z.string().nullable(),
  permissions: z.object({ microphone: PermissionState, speech: PermissionState }),
  detail: z.string(),
});
export type PresenceTestResult = z.infer<typeof PresenceTestResult>;

/** POST /api/voice/ack body. */
export const VoiceAckRequest = z.object({
  text: z.string().trim().min(1).max(4000),
  conversationId: z.string().min(1).max(200).optional(),
});
export type VoiceAckRequest = z.infer<typeof VoiceAckRequest>;

// ---------------------------------------------------------------------------
// wake word
// ---------------------------------------------------------------------------

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Matcher for a wake word. "jarvis" is matched fuzzily (recognisers hear "jarvis",
 * "jarvs", "jarves", "javis", "jarvus", "charvis"); any other word is matched on word
 * boundaries, case-insensitively, with runs of whitespace tolerated inside multi-word phrases.
 */
export function wakeWordRegex(word: string = DEFAULT_WAKE_WORD): RegExp {
  const w = word.trim().toLowerCase();
  if (w === DEFAULT_WAKE_WORD) return /\bjarvis\b|\bjarv?is\b|\bjarv(?:es|us|iss|ez)\b|\bcharvis\b|\bjervis\b/i;
  const parts = w.split(/\s+/).map(escapeRegExp);
  return new RegExp(`\\b${parts.join("\\s+")}\\b`, "i");
}

export interface WakeMatch {
  /** Index of the wake word in `text`. */
  index: number;
  /** The matched token(s) as heard. */
  matched: string;
  /** Text after the wake word (trimmed of leading punctuation/space). */
  after: string;
  /** Text before the wake word. */
  before: string;
}

/** Find the LAST occurrence of the wake word in a transcript (the most recent summons). */
export function matchWakeWord(text: string, word: string = DEFAULT_WAKE_WORD): WakeMatch | null {
  if (!text) return null;
  const re = new RegExp(wakeWordRegex(word).source, "gi");
  let last: RegExpExecArray | null = null;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    last = m;
    if (m[0].length === 0) re.lastIndex++;
  }
  if (!last) return null;
  const index = last.index;
  const matched = last[0];
  const after = text
    .slice(index + matched.length)
    .replace(/^[\s,.!?;:—-]+/, "")
    .trim();
  return { index, matched, after, before: text.slice(0, index).trim() };
}

/** "stop" / "never mind" / "cancel" — spoken while JARVIS works or talks. */
export function isStopPhrase(text: string): boolean {
  const t = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return false;
  return /^(?:(?:ok|okay|jarvis|please|no|hey),?\s+)*(?:stop|never ?mind|cancel(?: that)?|forget it|that'?s enough|be quiet|shut up|quiet|enough|nevermind)(?:,?\s+(?:jarvis|please|now|that))*$/.test(t);
}

// ---------------------------------------------------------------------------
// utterance segmentation
// ---------------------------------------------------------------------------

export interface TranscriptEvent {
  kind: "partial" | "final";
  /** Cumulative transcript of the current recogniser session. */
  text: string;
  at: number;
}

export type SegmenterEvent =
  | { type: "wake"; at: number; /** Words heard after the wake word in the same breath (may be ""). */ inline: string }
  | { type: "hearing"; text: string; at: number }
  | { type: "utterance"; text: string; at: number; reason: "silence" | "final" | "max" }
  | { type: "stop"; at: number }
  | { type: "timeout"; at: number };

export interface SegmenterOptions {
  wakeWord?: string;
  /** Silence after the last transcript change that ends the utterance (default 1200 ms). */
  silenceMs?: number;
  /** Hard cap on one utterance (default 12 000 ms). */
  maxMs?: number;
  /** Give up waiting for words after the wake word (default 6000 ms) → "timeout". */
  idleAfterWakeMs?: number;
  /** When false the segmenter is already "awake" (push-to-talk / phone mic button). */
  requireWakeWord?: boolean;
}

/**
 * Turns a stream of cumulative recogniser transcripts into discrete utterances.
 * Pure + timer-free: feed `push()` for transcript events and `tick(now)` on a clock
 * (every ~100–250 ms); both return the events to act on. A recogniser session
 * restart (text resets to "") is handled by `reset()`.
 *
 *   idle ──wake word──▶ capturing ──silence/final/max──▶ idle (emits "utterance")
 */
export class UtteranceSegmenter {
  private readonly wakeWord: string;
  private readonly silenceMs: number;
  private readonly maxMs: number;
  private readonly idleAfterWakeMs: number;
  private readonly requireWake: boolean;

  private capturing = false;
  /** Session transcript at the moment of the wake (the utterance = text after this). */
  private baseText = "";
  private baseIndex = 0;
  private captured = "";
  private wakeAt = 0;
  private lastChangeAt = 0;
  private lastSessionText = "";

  constructor(opts: SegmenterOptions = {}) {
    this.wakeWord = opts.wakeWord ?? DEFAULT_WAKE_WORD;
    this.silenceMs = opts.silenceMs ?? 1200;
    this.maxMs = opts.maxMs ?? 12_000;
    this.idleAfterWakeMs = opts.idleAfterWakeMs ?? 6000;
    this.requireWake = opts.requireWakeWord ?? true;
  }

  get isCapturing(): boolean {
    return this.capturing;
  }

  /** The utterance text accumulated so far (while capturing). */
  get current(): string {
    return this.captured;
  }

  /** A recogniser session restarted (cumulative text starts over). Capture, if any, continues. */
  reset(): void {
    this.lastSessionText = "";
    this.baseText = "";
    this.baseIndex = 0;
    // While capturing, `captured` is kept: the new session's text appends to it.
    if (this.capturing) this.carry = this.captured;
  }

  /** Utterance text captured in earlier recogniser sessions (joined before the current tail). */
  private carry = "";

  /** Begin capturing without a wake word (push-to-talk, barge-in). */
  wake(at: number): SegmenterEvent[] {
    this.capturing = true;
    this.baseText = this.lastSessionText;
    this.baseIndex = this.lastSessionText.length;
    this.captured = "";
    this.carry = "";
    this.wakeAt = at;
    this.lastChangeAt = at;
    return [{ type: "wake", at, inline: "" }];
  }

  /** Abandon the current capture (e.g. the owner said "stop"). */
  cancel(): void {
    this.capturing = false;
    this.captured = "";
    this.carry = "";
  }

  push(ev: TranscriptEvent): SegmenterEvent[] {
    const out: SegmenterEvent[] = [];
    const text = ev.text ?? "";
    // Shorter text than before means the recogniser started over (new session).
    if (text.length < this.lastSessionText.length && !text.startsWith(this.lastSessionText.slice(0, Math.min(8, text.length)))) {
      this.baseText = "";
      this.baseIndex = 0;
      this.lastSessionText = "";
    }
    // Push-to-talk: the capture starts at the PREVIOUS session text, so the words of
    // this very event are already part of the utterance.
    if (!this.capturing && !this.requireWake) out.push(...this.wake(ev.at));
    this.lastSessionText = text;

    if (!this.capturing) {
      {
        const m = matchWakeWord(text, this.wakeWord);
        if (!m) return out;
        this.capturing = true;
        this.wakeAt = ev.at;
        this.lastChangeAt = ev.at;
        this.baseIndex = m.index + m.matched.length;
        this.baseText = text.slice(0, this.baseIndex);
        this.captured = m.after;
        this.carry = "";
        out.push({ type: "wake", at: ev.at, inline: m.after });
        if (m.after) out.push({ type: "hearing", text: m.after, at: ev.at });
        if (isStopPhrase(m.after)) {
          this.cancel();
          out.push({ type: "stop", at: ev.at });
          return out;
        }
        if (ev.kind === "final" && m.after) {
          out.push(this.finish(ev.at, "final"));
        }
        return out;
      }
    }

    // Capturing: the utterance is the session text after the wake position.
    const rawTail = text.length >= this.baseIndex && text.startsWith(this.baseText) ? text.slice(this.baseIndex) : text;
    let tail = rawTail.replace(/^[\s,.!?;:—-]+/, "").trim();
    // A second summons mid-utterance restarts the capture ("jarvis… no, jarvis, what time is it").
    const again = this.requireWake ? matchWakeWord(tail, this.wakeWord) : null;
    if (again && again.index > 0) {
      const tailStart = text.length - rawTail.length + (rawTail.length - rawTail.replace(/^[\s,.!?;:—-]+/, "").length);
      this.baseIndex = tailStart + again.index + again.matched.length;
      this.baseText = text.slice(0, this.baseIndex);
      this.carry = "";
      tail = again.after;
      this.wakeAt = ev.at;
      out.push({ type: "wake", at: ev.at, inline: tail });
    }
    if (this.carry) tail = tail ? `${this.carry} ${tail}` : this.carry;
    if (tail !== this.captured) {
      this.captured = tail;
      this.lastChangeAt = ev.at;
      if (tail) out.push({ type: "hearing", text: tail, at: ev.at });
    }
    if (isStopPhrase(this.captured)) {
      this.cancel();
      out.push({ type: "stop", at: ev.at });
      return out;
    }
    if (ev.kind === "final" && this.captured) {
      out.push(this.finish(ev.at, "final"));
      return out;
    }
    if (this.captured && ev.at - this.wakeAt >= this.maxMs) out.push(this.finish(ev.at, "max"));
    return out;
  }

  /** Drive the silence / max / idle timers. Call every ~100–250 ms. */
  tick(now: number): SegmenterEvent[] {
    if (!this.capturing) return [];
    if (this.captured) {
      if (now - this.lastChangeAt >= this.silenceMs) return [this.finish(now, "silence")];
      if (now - this.wakeAt >= this.maxMs) return [this.finish(now, "max")];
      return [];
    }
    if (now - this.wakeAt >= this.idleAfterWakeMs) {
      this.cancel();
      return [{ type: "timeout", at: now }];
    }
    return [];
  }

  private finish(at: number, reason: "silence" | "final" | "max"): SegmenterEvent {
    const text = this.captured.trim();
    this.capturing = false;
    this.captured = "";
    this.carry = "";
    return { type: "utterance", text, at, reason };
  }
}

// ---------------------------------------------------------------------------
// speech-onset energy detector (barge-in)
// ---------------------------------------------------------------------------

export interface OnsetDetectorOptions {
  /** Onset = RMS above max(absoluteFloor, noiseFloor * ratio) for `sustainMs` (default 150). */
  sustainMs?: number;
  /** Multiplier over the adapted noise floor (default 3). */
  ratio?: number;
  /** Never trigger below this RMS (0..1; default 0.02) — rules out silence jitter. */
  absoluteFloor?: number;
  /** Noise-floor adaptation rate per sample (0..1; default 0.05). */
  adapt?: number;
  /** Initial noise floor (default 0.01). */
  initialFloor?: number;
  /** After an onset fires, stay quiet this long (default 800 ms). */
  refractoryMs?: number;
}

/** While loud, the floor creeps up at this fraction of `adapt` (a persistent fan becomes "quiet" within ~2 min at 10 Hz; a few seconds of speech barely moves it). */
export const ONSET_LOUD_ADAPT_FACTOR = 0.02;

/**
 * Pure energy-based speech onset detector. Feed RMS samples (0..1) with
 * timestamps; `push()` returns true exactly once per onset — when the level has
 * stayed above the adaptive threshold for `sustainMs`. It re-arms only after the
 * level drops back below the threshold (continuous speech is ONE onset) and never
 * sooner than `refractoryMs` after the last onset. The floor adapts while the
 * signal is quiet; while loud it creeps up only very slowly, so sustained speech
 * does not raise it but a steady background noise is eventually learned.
 */
export class OnsetDetector {
  private readonly sustainMs: number;
  private readonly ratio: number;
  private readonly absoluteFloor: number;
  private readonly adapt: number;
  private readonly refractoryMs: number;
  private floor: number;
  private aboveSince: number | null = null;
  private firedAt = -Infinity;
  private armed = true;
  private lastLevel = 0;

  constructor(opts: OnsetDetectorOptions = {}) {
    this.sustainMs = opts.sustainMs ?? 150;
    this.ratio = opts.ratio ?? 3;
    this.absoluteFloor = opts.absoluteFloor ?? 0.02;
    this.adapt = opts.adapt ?? 0.05;
    this.refractoryMs = opts.refractoryMs ?? 800;
    this.floor = opts.initialFloor ?? 0.01;
  }

  /** Current adaptive threshold (RMS). */
  get threshold(): number {
    return Math.max(this.absoluteFloor, this.floor * this.ratio);
  }

  get noiseFloor(): number {
    return this.floor;
  }

  get level(): number {
    return this.lastLevel;
  }

  /** True while the level is above the threshold (not necessarily sustained yet). */
  get isLoud(): boolean {
    return this.aboveSince !== null;
  }

  /** Reset the sustain window and re-arm (e.g. when the mic stream restarts). The floor is kept. */
  reset(): void {
    this.aboveSince = null;
    this.armed = true;
  }

  push(rms: number, at: number): boolean {
    const level = Number.isFinite(rms) ? Math.max(0, Math.min(1, rms)) : 0;
    this.lastLevel = level;
    const thr = this.threshold;
    if (level >= thr) {
      if (this.aboveSince === null) this.aboveSince = at;
      // Loud: the floor creeps up very slowly (persistent noise is learned; speech is not).
      this.floor += (level - this.floor) * this.adapt * ONSET_LOUD_ADAPT_FACTOR;
      if (this.armed && at - this.aboveSince >= this.sustainMs && at - this.firedAt >= this.refractoryMs) {
        this.firedAt = at;
        this.armed = false;
        return true;
      }
      return false;
    }
    this.aboveSince = null;
    this.armed = true;
    // Quiet: adapt the floor normally.
    this.floor += (level - this.floor) * this.adapt;
    if (this.floor < 0.0005) this.floor = 0.0005;
    return false;
  }
}

// ---------------------------------------------------------------------------
// barge-in gate (used by the Mac ears and the PWA while JARVIS is speaking)
// ---------------------------------------------------------------------------

export interface BargeInGateOptions {
  /** Ignore everything this long after speech starts (playback ramp-up; default 400 ms). */
  graceMs?: number;
  /** Required sustained duration above threshold (default 150 ms). */
  sustainMs?: number;
  /** Threshold = max(absoluteFloor, selfLevel * ratio + margin). */
  ratio?: number;
  margin?: number;
  absoluteFloor?: number;
  /** Self-level tracker: attack (rising) and release (falling) smoothing per sample. */
  attack?: number;
  release?: number;
}

/**
 * While JARVIS speaks, the microphone hears JARVIS. Only a clearly LOUDER onset
 * (the owner talking over it) counts. The gate learns the self-voice level from the
 * first samples of each utterance and fires once when the level stays well above it
 * for `sustainMs`. Pure: feed RMS samples with timestamps.
 */
export class BargeInGate {
  private readonly startedAt: number;
  private readonly graceMs: number;
  private readonly sustainMs: number;
  private readonly ratio: number;
  private readonly margin: number;
  private readonly absoluteFloor: number;
  private readonly attack: number;
  private readonly release: number;
  private self = 0;
  private aboveSince: number | null = null;
  private fired = false;

  constructor(startedAt: number, opts: BargeInGateOptions = {}) {
    this.startedAt = startedAt;
    this.graceMs = opts.graceMs ?? 400;
    this.sustainMs = opts.sustainMs ?? 150;
    this.ratio = opts.ratio ?? 2.2;
    this.margin = opts.margin ?? 0.01;
    this.absoluteFloor = opts.absoluteFloor ?? 0.03;
    this.attack = opts.attack ?? 0.35;
    this.release = opts.release ?? 0.02;
  }

  /** Learned level of JARVIS's own voice at the mic. */
  get selfLevel(): number {
    return this.self;
  }

  get threshold(): number {
    return Math.max(this.absoluteFloor, this.self * this.ratio + this.margin);
  }

  get hasFired(): boolean {
    return this.fired;
  }

  /** Returns true exactly once: the owner is talking over JARVIS. */
  push(rms: number, at: number): boolean {
    if (this.fired) return false;
    const level = Number.isFinite(rms) ? Math.max(0, Math.min(1, rms)) : 0;
    if (at - this.startedAt < this.graceMs) {
      // Learn the self level quickly during the grace window.
      this.self = this.self === 0 ? level : this.self + (level - this.self) * this.attack;
      return false;
    }
    if (level >= this.threshold) {
      if (this.aboveSince === null) this.aboveSince = at;
      if (at - this.aboveSince >= this.sustainMs) {
        this.fired = true;
        return true;
      }
      return false;
    }
    this.aboveSince = null;
    // Below threshold: keep tracking JARVIS's own level (fast up, slow down).
    const k = level > this.self ? this.attack : this.release;
    this.self += (level - this.self) * k;
    return false;
  }
}

/** RMS of PCM float samples (-1..1) or Web Audio byte time-domain data (0..255 centred at 128). */
export function rmsOf(samples: ArrayLike<number>, byteDomain = false): number {
  const n = samples.length;
  if (!n) return 0;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const v = byteDomain ? (samples[i] - 128) / 128 : samples[i];
    acc += v * v;
  }
  return Math.sqrt(acc / n);
}

// ---------------------------------------------------------------------------
// acknowledgements
// ---------------------------------------------------------------------------

/** Word-count cap for a spoken acknowledgement. */
export const ACK_MAX_WORDS = 8;

/**
 * Deterministic acknowledgement phrases. `{addr}` is replaced by the persona
 * address ("sir", a first name) or dropped. Grouped by the shape of the request.
 */
export const ACK_FALLBACKS: Record<"question" | "lookup" | "action" | "generic", readonly string[]> = {
  question: ["Let me check{, addr}.", "One moment{, addr}.", "Looking into that{, addr}.", "Checking{, addr}."],
  lookup: ["Checking now{, addr}.", "Searching{, addr}.", "On it{, addr}.", "Looking that up{, addr}."],
  action: ["Right away{, addr}.", "Certainly{, addr}.", "On it{, addr}.", "Consider it done{, addr}.", "Straight away{, addr}."],
  generic: ["Right away{, addr}.", "One moment{, addr}.", "Very good{, addr}.", "Of course{, addr}.", "Working on it{, addr}."],
};

export function classifyAckIntent(text: string): keyof typeof ACK_FALLBACKS {
  const t = text.trim().toLowerCase();
  if (/^(?:search|find|look up|lookup|google|check|show me|list|what'?s the (?:weather|time|news|price)|how much|where is|where'?s)\b/.test(t) || /\b(?:search|look up|find out)\b/.test(t)) return "lookup";
  if (/^(?:send|open|create|make|set|schedule|remind|turn|play|pause|stop|start|run|write|draft|text|message|email|call|add|delete|remove|book|order|install|update|close|launch|mute|unmute|lock)\b/.test(t) || /^(?:please|can you|could you|would you|will you)\s+(?:send|open|create|make|set|schedule|remind|turn|play|run|write|draft|text|message|email|call|add|delete|remove|book|order|update|close|launch)\b/.test(t)) return "action";
  if (/\?\s*$/.test(t) || /^(?:what|who|when|where|why|how|which|is|are|do|does|did|can|could|should|would|will|am|was|were|have|has)\b/.test(t)) return "question";
  return "generic";
}

/** Small stable string hash (FNV-1a 32-bit). */
export function stableHash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Fill the `{, addr}` slot: ", sir" / ", Tony" / nothing. */
export function applyAddress(phrase: string, address: string): string {
  const a = address.trim();
  return phrase.replace(/\{, addr\}/g, a ? `, ${a}` : "");
}

/** Deterministic acknowledgement for a request (same text → same phrase). */
export function pickFallbackAck(text: string, address = "sir"): string {
  const group = ACK_FALLBACKS[classifyAckIntent(text)];
  const phrase = group[stableHash(text.trim().toLowerCase()) % group.length]!;
  return applyAddress(phrase, address);
}

/**
 * Clean a model-produced acknowledgement: strip quotes/markdown, first line only,
 * ≤ ACK_MAX_WORDS words, ends with punctuation. Returns null when unusable.
 */
export function sanitizeAck(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = String(raw)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)[0] ?? "";
  s = s
    .replace(/^["'“‘`*_]+|["'”’`*_]+$/g, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s || !/[\p{L}]/u.test(s)) return null;
  if (/https?:\/\//i.test(s)) return null;
  const words = s.split(" ").filter(Boolean);
  if (words.length > ACK_MAX_WORDS) return null;
  if (s.length > 60) return null;
  if (!/[.!?…]$/.test(s)) s += ".";
  return s;
}
