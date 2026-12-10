// Voice-turn latency tracker (Telegram voice notes): each turn records stage
// marks (ms since the note arrived), logs ONE compact `voice-turn:` line when it
// finishes, and keeps the last VOICE_TURN_HISTORY records in memory for
// GET /api/voice/latency. Pure in-memory, no timers — and no exported function
// ever throws, so instrumentation can never break a voice turn.
import { log } from "../util/log";

export type VoiceTurnStage =
  | "downloaded" // inbound audio fetched from Telegram
  | "transcribed" // STT finished
  | "agent_start" // model turn started
  | "agent_first_token" // first text delta from the model
  | "agent_done" // reply text complete
  | "ack_uploaded" // spoken acknowledgement delivered (escalated turns only)
  | "tts_first" // first voice note synthesized + encoded
  | "upload_first" // first voice note accepted by Telegram
  | "upload_last"; // last voice note accepted by Telegram

export interface VoiceTurnInfo {
  channel?: string;
  /** Length of the inbound audio in seconds. */
  audioSec?: number;
  /** True when the STT model had to be loaded for this note (cold start). */
  sttCold?: boolean;
  /** "fast" = answered by the fast voice pass; "escalated" = fast pass handed over to the full turn; "full" = full turn only. */
  path?: "fast" | "full" | "escalated";
  model?: string;
  effort?: string;
  iterations?: number;
  toolCalls?: number;
  /** Characters in the reply text. */
  chars?: number;
  /** Voice notes uploaded for the reply. */
  notes?: number;
  status?: "ok" | "text_fallback" | "no_reply" | "failed";
  error?: string;
}

export interface VoiceTurnRecord extends VoiceTurnInfo {
  id: string;
  /** Epoch ms when the voice note arrived. */
  receivedAt: number;
  /** Milliseconds since `receivedAt` for every stage that was reached. */
  marks: Partial<Record<VoiceTurnStage, number>>;
  /** receivedAt → finish (ms). */
  totalMs: number;
  /** The compact log line (same text that is logged). */
  line: string;
}

export interface VoiceTurnTrace {
  readonly id: string;
  /** Record a stage at `at` (epoch ms, default now). First call per stage wins, except "upload_last" where the latest wins. No-op after finish(). */
  mark(stage: VoiceTurnStage, at?: number): void;
  /** Merge metadata. No-op after finish(). */
  set(info: Partial<VoiceTurnInfo>): void;
  /** Add n (default 1) to toolCalls. */
  addToolCalls(n?: number): void;
  /** Close the turn: compute totals, log ONE line, push to the ring buffer. Idempotent (second call returns the same record, logs nothing). */
  finish(status?: VoiceTurnInfo["status"], error?: string): VoiceTurnRecord;
}

/** Finished turns kept in memory (oldest dropped first). */
export const VOICE_TURN_HISTORY = 50;

const STAGES: ReadonlySet<string> = new Set<VoiceTurnStage>([
  "downloaded",
  "transcribed",
  "agent_start",
  "agent_first_token",
  "agent_done",
  "ack_uploaded",
  "tts_first",
  "upload_first",
  "upload_last",
]);
const PATHS: ReadonlySet<string> = new Set(["fast", "full", "escalated"]);
const STATUSES: ReadonlySet<string> = new Set(["ok", "text_fallback", "no_reply", "failed"]);
const ERROR_MAX = 200;
const STRING_MAX = 200;

const defaultLog = (line: string) => log(line);
let clock: () => number = Date.now;
let logLine: (line: string) => void = defaultLog;
let counter = 0;
const ring: VoiceTurnRecord[] = [];

function now(): number {
  try {
    const t = clock();
    if (Number.isFinite(t)) return t;
  } catch {
    // fall through
  }
  return Date.now();
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** One-line, length-capped string (keeps the log line on one line). */
function clean(v: unknown, max = STRING_MAX): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max) : s;
}

/** Copy only well-formed fields from `info` into `into`. */
function mergeInfo(into: VoiceTurnInfo, info: unknown): void {
  if (!info || typeof info !== "object") return;
  const i = info as Record<string, unknown>;
  const str = (k: "channel" | "model" | "effort") => {
    const v = clean(i[k]);
    if (v !== undefined) into[k] = v;
  };
  const num = (k: "audioSec" | "iterations" | "toolCalls" | "chars" | "notes") => {
    if (finite(i[k]) && (i[k] as number) >= 0) into[k] = i[k] as number;
  };
  str("channel");
  str("model");
  str("effort");
  num("audioSec");
  num("iterations");
  num("toolCalls");
  num("chars");
  num("notes");
  if (typeof i.sttCold === "boolean") into.sttCold = i.sttCold;
  if (typeof i.path === "string" && PATHS.has(i.path)) into.path = i.path as VoiceTurnInfo["path"];
  if (typeof i.status === "string" && STATUSES.has(i.status)) into.status = i.status as VoiceTurnInfo["status"];
  const e = clean(i.error, ERROR_MAX);
  if (e) into.error = e;
}

type Marks = Partial<Record<VoiceTurnStage, number>>;

interface Segments {
  dl: number | null;
  stt: number | null;
  agentFirst: number | null;
  agent: number | null;
  ttsFirst: number | null;
  uploadFirst: number | null;
  firstAudio: number | null;
}

function span(marks: Marks, from: VoiceTurnStage | null, to: VoiceTurnStage): number | null {
  const b = marks[to];
  const a = from === null ? 0 : marks[from];
  if (!finite(a) || !finite(b)) return null;
  return Math.round(b - a);
}

function segments(marks: Marks): Segments {
  const audio = [marks.ack_uploaded, marks.upload_first].filter(finite);
  return {
    dl: span(marks, null, "downloaded"),
    stt: span(marks, "downloaded", "transcribed"),
    agentFirst: span(marks, "agent_start", "agent_first_token"),
    agent: span(marks, "agent_start", "agent_done"),
    ttsFirst: span(marks, "agent_done", "tts_first"),
    uploadFirst: span(marks, "tts_first", "upload_first"),
    firstAudio: audio.length ? Math.round(Math.min(...audio)) : null,
  };
}

const ms = (v: number | null | undefined) => (finite(v) ? `${Math.round(v)}ms` : "-");

/** The compact `voice-turn:` log line for a record. */
export function formatVoiceTurn(r: Omit<VoiceTurnRecord, "line">): string {
  try {
    const marks: Marks = r.marks && typeof r.marks === "object" ? r.marks : {};
    const s = segments(marks);
    const head = [`total=${ms(r.totalMs)}`, `first_audio=${ms(s.firstAudio)}`];
    if (finite(marks.ack_uploaded)) head.push(`ack=${ms(marks.ack_uploaded)}`);
    head.push(`dl=${ms(s.dl)}`, `stt=${ms(s.stt)}${r.sttCold === true ? " cold" : ""}`);
    head.push(`agent_first=${ms(s.agentFirst)}`, `agent=${ms(s.agent)}`, `tts_first=${ms(s.ttsFirst)}`, `upload_first=${ms(s.uploadFirst)}`);
    const meta: string[] = [];
    if (r.path !== undefined) meta.push(`path=${r.path}`);
    if (r.model !== undefined) meta.push(`model=${r.model}`);
    if (r.effort !== undefined) meta.push(`effort=${r.effort}`);
    meta.push(`tools=${finite(r.toolCalls) ? r.toolCalls : 0}`);
    if (r.iterations !== undefined) meta.push(`iters=${r.iterations}`);
    if (r.chars !== undefined) meta.push(`chars=${r.chars}`);
    if (r.notes !== undefined) meta.push(`notes=${r.notes}`);
    if (finite(r.audioSec)) meta.push(`audio=${r.audioSec.toFixed(1)}s`);
    meta.push(`status=${r.status ?? "no_reply"}`);
    if (r.error) meta.push(`error=${JSON.stringify(String(r.error))}`);
    return `voice-turn: ${head.join(" ")} (${meta.join(", ")})`;
  } catch {
    return "voice-turn: (unformattable record)";
  }
}

/** Start tracing one voice turn; `receivedAt` defaults to now. */
export function beginVoiceTurn(init?: { receivedAt?: number } & Partial<VoiceTurnInfo>): VoiceTurnTrace {
  let receivedAt = now();
  const info: VoiceTurnInfo = {};
  const marks: Marks = {};
  let record: VoiceTurnRecord | null = null;
  try {
    if (init && finite(init.receivedAt) && init.receivedAt >= 0) receivedAt = init.receivedAt;
    mergeInfo(info, init);
  } catch {
    // keep defaults
  }
  const id = `vt_${Math.floor(receivedAt).toString(36)}_${(++counter).toString(36)}`;

  return {
    id,
    mark(stage, at) {
      try {
        if (record || typeof stage !== "string" || !STAGES.has(stage)) return;
        const t = finite(at) ? at : now();
        const offset = Math.max(0, Math.round(t - receivedAt));
        const prev = marks[stage];
        if (prev === undefined) marks[stage] = offset;
        else if (stage === "upload_last" && offset > prev) marks[stage] = offset;
      } catch {
        // instrumentation must never break a turn
      }
    },
    set(next) {
      try {
        if (!record) mergeInfo(info, next);
      } catch {
        // ignore
      }
    },
    addToolCalls(n = 1) {
      try {
        if (record || !finite(n) || n < 0) return;
        info.toolCalls = (info.toolCalls ?? 0) + Math.round(n);
      } catch {
        // ignore
      }
    },
    finish(status, error) {
      if (record) return record;
      try {
        const end = finite(marks.upload_last) ? marks.upload_last : Math.max(0, Math.round(now() - receivedAt));
        const explicit = typeof status === "string" && STATUSES.has(status) ? status : undefined;
        const resolved: VoiceTurnInfo["status"] = explicit ?? (marks.upload_first !== undefined ? "ok" : info.status ?? "no_reply");
        const err = clean(error, ERROR_MAX) || info.error;
        const base: Omit<VoiceTurnRecord, "line"> = {
          ...info,
          id,
          receivedAt,
          toolCalls: info.toolCalls ?? 0,
          status: resolved,
          marks: { ...marks },
          totalMs: end,
        };
        if (err) base.error = err;
        else delete base.error;
        record = { ...base, line: formatVoiceTurn(base) };
      } catch {
        record = { id, receivedAt, marks: { ...marks }, totalMs: 0, status: "failed", line: "voice-turn: (finish failed)" };
      }
      try {
        ring.push(record);
        if (ring.length > VOICE_TURN_HISTORY) ring.splice(0, ring.length - VOICE_TURN_HISTORY);
      } catch {
        // ignore
      }
      try {
        logLine(record.line);
      } catch {
        // a broken logger must not break the turn
      }
      return record;
    },
  };
}

function clampLimit(limit: unknown): number {
  if (!finite(limit)) return VOICE_TURN_HISTORY;
  const n = Math.floor(limit);
  if (n < 1) return VOICE_TURN_HISTORY;
  return Math.min(n, VOICE_TURN_HISTORY);
}

/** Newest first, at most `limit` (default and max VOICE_TURN_HISTORY). Returns copies. */
export function recentVoiceTurns(limit?: number): VoiceTurnRecord[] {
  try {
    const n = clampLimit(limit);
    return ring
      .slice(-n)
      .reverse()
      .map((r) => ({ ...r, marks: { ...r.marks } }));
  } catch {
    return [];
  }
}

function median(values: (number | null)[]): number | null {
  const v = values.filter(finite).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : Math.round((v[mid - 1]! + v[mid]!) / 2);
}

/** Payload for GET /api/voice/latency. */
export function voiceLatencyReport(limit?: number): {
  count: number;
  limit: number;
  medians: { totalMs: number | null; firstAudioMs: number | null; sttMs: number | null; agentMs: number | null; ttsFirstMs: number | null };
  turns: VoiceTurnRecord[];
} {
  const n = clampLimit(limit);
  try {
    const turns = recentVoiceTurns(n);
    const segs = turns.map((t) => segments(t.marks));
    return {
      count: turns.length,
      limit: n,
      medians: {
        totalMs: median(turns.map((t) => t.totalMs)),
        firstAudioMs: median(segs.map((s) => s.firstAudio)),
        sttMs: median(segs.map((s) => s.stt)),
        agentMs: median(segs.map((s) => s.agent)),
        ttsFirstMs: median(segs.map((s) => s.ttsFirst)),
      },
      turns,
    };
  } catch {
    return { count: 0, limit: n, medians: { totalMs: null, firstAudioMs: null, sttMs: null, agentMs: null, ttsFirstMs: null }, turns: [] };
  }
}

/** Test hook: clear the history and the id counter. */
export function _resetVoiceLatencyForTests(): void {
  ring.length = 0;
  counter = 0;
}

/** Test hook: inject a clock and a log sink (null/omitted restores the default). */
export function _setVoiceLatencyClockForTests(nowFn: (() => number) | null, logFn?: ((line: string) => void) | null): void {
  clock = nowFn ?? Date.now;
  logLine = logFn ?? defaultLog;
}
