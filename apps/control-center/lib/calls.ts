// Pure helpers for the PWA "JARVIS is calling" experience (MK2-API "Calls").
//
// Nothing in here touches the DOM, the network or audio — CallSheet.tsx drives
// the side effects and folds results through `reduceCall`. Everything is
// unit-tested under lib/__tests__/calls.test.ts.

// ---------------------------------------------------------------------------
// Server-side shapes (CallRecord per docs/MK2-API.md)

export type CallStatus =
  | "queued"
  | "ringing"
  | "in-progress"
  | "completed"
  | "failed"
  | "no-answer"
  | "busy"
  | "declined"
  | "answered";

export type CallBackend = "twilio" | "pwa";

export interface CallTranscriptEntry {
  role: "assistant" | "user" | "system";
  text: string;
  at: number;
}

export interface CallRecord {
  id: string;
  backend: CallBackend | string;
  to: string;
  status: CallStatus | string;
  startedAt: number;
  endedAt?: number | null;
  durationSec?: number;
  message: string;
  transcript: CallTranscriptEntry[];
  error?: string;
}

/** Statuses after which a call can never ring or be answered again. */
export const TERMINAL_CALL_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "no-answer",
  "busy",
  "declined",
]);

export function isTerminalStatus(status: string | null | undefined): boolean {
  return !!status && TERMINAL_CALL_STATUSES.has(status);
}

/** A call the sheet should present as incoming (ring for). */
export function isRingingStatus(status: string | null | undefined): boolean {
  return status === "ringing" || status === "queued";
}

/** A call that has been picked up and is live. */
export function isLiveStatus(status: string | null | undefined): boolean {
  return status === "answered" || status === "in-progress";
}

// ---------------------------------------------------------------------------
// WS global `call` events — {id, status, message?}; tolerate an envelope.

export interface CallEvent {
  id: string;
  status: CallStatus | string;
  message?: string;
  error?: string;
}

export function parseCallEvent(data: unknown): CallEvent | null {
  if (!data || typeof data !== "object") return null;
  const env = data as { call?: unknown; id?: unknown; callId?: unknown; status?: unknown };
  const src = (env.call && typeof env.call === "object" ? env.call : data) as Record<string, unknown>;
  const id = typeof src.id === "string" ? src.id : typeof src.callId === "string" ? src.callId : null;
  const status = typeof src.status === "string" ? src.status : null;
  if (!id || !status) return null;
  const out: CallEvent = { id, status };
  if (typeof src.message === "string") out.message = src.message;
  if (typeof src.error === "string") out.error = src.error;
  return out;
}

// ---------------------------------------------------------------------------
// POST /api/calls/:id/say + /answer responses — shape is daemon-defined, so
// accept the plausible spellings and normalise.

export interface SayResult {
  /** What JARVIS says next ("" when the daemon returned nothing speakable). */
  text: string;
  /** True when the daemon wants the call to end after `text` is spoken. */
  hangup: boolean;
}

/** Closing phrases JARVIS uses when a response does not carry an explicit flag. */
const GOODBYE_RE = /\b(goodbye|good-bye|bye for now|ending the call|hanging up|that will be all|that'll be all|signing off)\b[.!…]*\s*$/i;

/** Detect "please hang up" from a /say or /answer response. */
export function shouldHangup(resp: unknown): boolean {
  if (!resp || typeof resp !== "object") return false;
  const r = resp as Record<string, unknown>;
  if (r.hangup === true || r.end === true || r.done === true) return true;
  if (r.action === "hangup") return true;
  if (typeof r.status === "string" && isTerminalStatus(r.status)) return true;
  const call = r.call as Record<string, unknown> | undefined;
  if (call && typeof call.status === "string" && isTerminalStatus(call.status)) return true;
  return false;
}

export function parseSayResponse(resp: unknown): SayResult {
  if (!resp || typeof resp !== "object") return { text: "", hangup: false };
  const r = resp as Record<string, unknown>;
  const candidates = [r.reply, r.text, r.message, r.say, r.speech];
  let text = "";
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) {
      text = c.trim();
      break;
    }
  }
  if (!text) {
    // Fall back to the last assistant line of an embedded CallRecord.
    const call = r.call as Partial<CallRecord> | undefined;
    const tr = Array.isArray(call?.transcript) ? call!.transcript : [];
    for (let i = tr.length - 1; i >= 0; i--) {
      if (tr[i]?.role === "assistant" && typeof tr[i].text === "string") {
        text = tr[i].text.trim();
        break;
      }
    }
  }
  return { text, hangup: shouldHangup(resp) };
}

/** Heuristic for a reply with no explicit flag: ends on a sign-off phrase. */
export function soundsLikeGoodbye(text: string): boolean {
  return GOODBYE_RE.test(text.trim());
}

// ---------------------------------------------------------------------------
// Sentence helpers

/** First non-empty line of the call message, trimmed, capped for the ring screen. */
export function firstLine(text: string | null | undefined, max = 140): string {
  if (!text) return "";
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return "";
  if (line.length <= max) return line;
  // Cut at a word boundary and add an ellipsis.
  const cut = line.slice(0, max);
  const sp = cut.lastIndexOf(" ");
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:]+$/, "") + "…";
}

/** "0:07", "12:03", "1:02:03". Negative / NaN → "0:00". */
export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

// ---------------------------------------------------------------------------
// UI state machine

export type CallPhase =
  | "idle" // no sheet
  | "ringing" // incoming, waiting for Answer / Decline
  | "connecting" // POST /answer in flight
  | "speaking" // JARVIS is talking
  | "listening" // mic open (or text field shown)
  | "thinking" // POST /say in flight
  | "ended"; // terminal; sheet shows a summary until dismissed

export type CallEndReason =
  | "completed" // JARVIS hung up / natural end
  | "hangup" // user pressed Hang up
  | "declined" // user declined
  | "no-answer" // daemon gave up ringing
  | "failed" // error
  | "remote"; // server reported a terminal status we did not initiate

export interface CallUiState {
  id: string | null;
  phase: CallPhase;
  /** Opening message from the daemon (what the ring screen previews). */
  message: string;
  transcript: CallTranscriptEntry[];
  /** When the ring started (ms epoch). */
  ringingAt: number | null;
  /** When the user answered (elapsed is measured from here). */
  answeredAt: number | null;
  endedAt: number | null;
  endReason: CallEndReason | null;
  error: string | null;
  /** Mic unusable → typed input. */
  textMode: boolean;
  /** Consecutive empty listening rounds (to show a nudge). */
  silentRounds: number;
}

export const INITIAL_CALL_STATE: CallUiState = {
  id: null,
  phase: "idle",
  message: "",
  transcript: [],
  ringingAt: null,
  answeredAt: null,
  endedAt: null,
  endReason: null,
  error: null,
  textMode: false,
  silentRounds: 0,
};

export type CallAction =
  | { type: "incoming"; id: string; message: string; at: number }
  | { type: "message"; id: string; message: string }
  | { type: "answering"; at: number }
  | { type: "answered"; at: number; message?: string }
  | { type: "speaking"; text: string; at: number }
  | { type: "listening" }
  | { type: "heard"; text: string; at: number }
  | { type: "thinking" }
  | { type: "silence" }
  | { type: "text_mode"; on: boolean }
  | { type: "error"; message: string }
  | { type: "server_status"; id: string; status: string; at: number; error?: string }
  | { type: "ended"; reason: CallEndReason; at: number; error?: string }
  | { type: "dismiss" };

const ACTIVE_PHASES: ReadonlySet<CallPhase> = new Set(["connecting", "speaking", "listening", "thinking"]);

/** True while the call is connected (after Answer, before end). */
export function isCallActive(state: CallUiState): boolean {
  return ACTIVE_PHASES.has(state.phase);
}

/** True while the sheet should be visible at all. */
export function isSheetVisible(state: CallUiState): boolean {
  return state.phase !== "idle";
}

export function reduceCall(state: CallUiState, action: CallAction): CallUiState {
  switch (action.type) {
    case "incoming": {
      // A new ring replaces an idle/ended sheet; a live call ignores it (the
      // daemon will mark the second one busy/no-answer).
      if (isCallActive(state) || (state.phase === "ringing" && state.id !== action.id)) return state;
      if (state.phase === "ringing" && state.id === action.id) return state;
      return {
        ...INITIAL_CALL_STATE,
        id: action.id,
        phase: "ringing",
        message: action.message,
        ringingAt: action.at,
      };
    }
    case "message":
      // Late-arriving opening line (e.g. the WS event carried only {id,status}).
      if (state.id !== action.id || state.phase === "idle" || state.message) return state;
      return { ...state, message: action.message };
    case "answering":
      if (state.phase !== "ringing") return state;
      return { ...state, phase: "connecting", answeredAt: action.at, error: null };
    case "answered": {
      if (state.phase !== "connecting" && state.phase !== "ringing") return state;
      return {
        ...state,
        phase: "speaking",
        answeredAt: state.answeredAt ?? action.at,
        message: action.message?.trim() ? action.message.trim() : state.message,
        error: null,
      };
    }
    case "speaking": {
      if (!isCallActive(state)) return state;
      const text = action.text.trim();
      const transcript = text ? [...state.transcript, { role: "assistant" as const, text, at: action.at }] : state.transcript;
      return { ...state, phase: "speaking", transcript, error: null };
    }
    case "listening":
      if (!isCallActive(state)) return state;
      return { ...state, phase: "listening" };
    case "heard": {
      if (!isCallActive(state)) return state;
      const text = action.text.trim();
      if (!text) return state;
      return {
        ...state,
        phase: "thinking",
        transcript: [...state.transcript, { role: "user", text, at: action.at }],
        silentRounds: 0,
        error: null,
      };
    }
    case "thinking":
      if (!isCallActive(state)) return state;
      return { ...state, phase: "thinking" };
    case "silence":
      if (!isCallActive(state)) return state;
      return { ...state, silentRounds: state.silentRounds + 1 };
    case "text_mode":
      if (state.phase === "idle") return state;
      return { ...state, textMode: action.on };
    case "error":
      if (state.phase === "idle") return state;
      return { ...state, error: action.message };
    case "server_status": {
      if (state.id !== action.id || state.phase === "idle" || state.phase === "ended") return state;
      if (isTerminalStatus(action.status)) {
        const reason: CallEndReason =
          action.status === "declined"
            ? "declined"
            : action.status === "no-answer" || action.status === "busy"
              ? "no-answer"
              : action.status === "failed"
                ? "failed"
                : "remote";
        return {
          ...state,
          phase: "ended",
          endedAt: action.at,
          endReason: reason,
          error: action.error ?? state.error,
        };
      }
      return state;
    }
    case "ended":
      if (state.phase === "idle" || state.phase === "ended") return state;
      return {
        ...state,
        phase: "ended",
        endedAt: action.at,
        endReason: action.reason,
        error: action.error ?? state.error,
      };
    case "dismiss":
      return INITIAL_CALL_STATE;
    default:
      return state;
  }
}

/** Milliseconds the call has been connected (0 before answer). */
export function elapsedMs(state: CallUiState, now: number): number {
  if (!state.answeredAt) return 0;
  const end = state.endedAt ?? now;
  return Math.max(0, end - state.answeredAt);
}

/** Human label for the end-of-call summary. */
export function endReasonLabel(reason: CallEndReason | null): string {
  switch (reason) {
    case "completed":
      return "Call ended";
    case "hangup":
      return "You hung up";
    case "declined":
      return "Declined";
    case "no-answer":
      return "Missed call";
    case "failed":
      return "Call failed";
    case "remote":
      return "Call ended";
    default:
      return "Call ended";
  }
}

/** Status line under the avatar for each phase. */
export function phaseLabel(state: CallUiState): string {
  switch (state.phase) {
    case "ringing":
      return "JARVIS is calling";
    case "connecting":
      return "Connecting…";
    case "speaking":
      return "JARVIS is speaking";
    case "listening":
      return state.textMode ? "Your turn — type a reply" : "Listening…";
    case "thinking":
      return "Thinking…";
    case "ended":
      return endReasonLabel(state.endReason);
    default:
      return "";
  }
}
