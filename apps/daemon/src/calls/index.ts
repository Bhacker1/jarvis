// Calls module (docs/MK2-API.md "Calls") — the free `pwa` backend.
//
// JARVIS "calls" the owner by ringing the installed Control Center PWA: a web
// push ("JARVIS is calling", requireInteraction) plus the WS global `call`
// event carrying the CallRecord. The page shows an incoming-call sheet; Answer
// → POST /api/calls/:id/answer (we return the opening line, the page speaks it
// through /api/voice/tts); then a live loop: mic → POST /api/calls/:id/say →
// agent turn on conversation `call:<id>` → spoken reply, until the agent emits
// the [HANGUP] token, the owner hangs up, or maxMinutes elapses.
//
// Nothing here synthesises audio: the PWA owns playback. The Twilio backend is
// accepted in settings but not implemented yet — "auto" and "twilio" resolve to
// "pwa" (with a warning for the latter).
//
// Boot contract (mk2/boot.ts): startCalls() / stopCalls().
// Pulse's quiet hours are consulted through a dynamic import of ../pulse with a
// safe fallback — this module never edits pulse/**.
import type { JarvisEventInput } from "@jarvis/core";
import type { CallBackend, CallRecord, CallStatus, EventUrgency } from "@jarvis/shared";
import { CALL_CONVERSATION_PREFIX, CALL_GLOBAL_KIND, CALL_SUPPRESSED_EVENT_TYPE, CALL_TERMINAL_STATUSES } from "@jarvis/shared";
import { bus } from "../core/bus";
import { emitEvent, hostLog } from "../core/host";
import * as repo from "../db/repo";
import * as mk2 from "../db/repo-mk2";
import type { PushPayload } from "../push";
import { readCallsSettings, type CallsSettings } from "../server/routes/settings";
import { hub } from "../server/ws";

export { callsConnector } from "./connector";

const SCOPE = "calls";

/** Re-ring (push again) this often while ringing… */
export const RING_INTERVAL_MS = 20_000;
/** …up to this many extra times (so 1 + 3 pushes), … */
export const MAX_RERINGS = 3;
/** …and give up as "no-answer" after this long. */
export const NO_ANSWER_MS = 90_000;
/** Push body = first N chars of the message. */
export const PUSH_BODY_CHARS = 80;
export const PUSH_TITLE = "JARVIS is calling";
export const HANGUP_TOKEN = "[HANGUP]";
export const TEST_CALL_MESSAGE = "This is JARVIS. Your calling channel works, sir.";
export const CALL_GUIDANCE =
  "You are on a live voice call with the user; reply in one or two short spoken sentences; if the user says goodbye/that's all, end with the single token [HANGUP]";
/** Spoken-turn budget: a call reply must come back fast. */
const CALL_TURN_MAX_ITERATIONS = 8;
const FALLBACK_REPLY = "Sorry, something went wrong on my end. Could you say that again?";
const GOODBYE_REPLY = "Goodbye.";

// ---------------------------------------------------------------------------
// errors (routes map these to HTTP statuses)
// ---------------------------------------------------------------------------

export class CallError extends Error {
  constructor(
    public readonly status: 400 | 404 | 409 | 503,
    message: string,
  ) {
    super(message);
    this.name = "CallError";
  }
}

// ---------------------------------------------------------------------------
// dependencies (swappable for tests: timers, push, agent, quiet hours)
// ---------------------------------------------------------------------------

export interface CallTurnInput {
  conversationId: string;
  input: { text: string };
  channel: string;
  extraGuidance: string;
  maxIterations: number;
}
export interface CallTurnResult {
  status: "succeeded" | "failed" | "cancelled" | "refused";
  text: string;
  error?: string;
}

export interface CallDeps {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  sendPush(payload: PushPayload): Promise<unknown>;
  subscriptionCount(): number;
  runTurn(opts: CallTurnInput): Promise<CallTurnResult>;
  /** Pulse quiet hours (dynamic import; false when the pulse module is unavailable). */
  isQuietHours(): Promise<boolean>;
  settings(): CallsSettings;
  broadcast(record: CallRecord): void;
  emitEvent(input: JarvisEventInput): void;
}

async function defaultIsQuietHours(): Promise<boolean> {
  try {
    const mod = (await import("../pulse")) as unknown as Record<string, unknown>;
    const fn = mod.isQuietHours;
    return typeof fn === "function" ? Boolean((fn as () => unknown)()) : false;
  } catch (e) {
    hostLog(SCOPE, "debug", "pulse module not loadable; assuming not quiet", { error: e });
    return false;
  }
}

const defaultDeps: CallDeps = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const h = setTimeout(fn, ms);
    (h as unknown as { unref?: () => void }).unref?.();
    return h;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  sendPush: async (p) => (await import("../push")).sendPushToAll(p),
  subscriptionCount: () => repo.listPushSubscriptions().length,
  runTurn: async (o) => {
    const agent = await import("../agent");
    const r = await agent.runAgentTurn(o);
    return { status: r.status, text: r.text, error: r.error };
  },
  isQuietHours: defaultIsQuietHours,
  settings: readCallsSettings,
  broadcast: (rec) => hub.global(CALL_GLOBAL_KIND, rec),
  emitEvent: (e) => void emitEvent(e, SCOPE),
};

let deps: CallDeps = { ...defaultDeps };

/** Test hook: override any dependency (null restores the defaults). */
export function __setCallDepsForTests(patch: Partial<CallDeps> | null): void {
  deps = patch ? { ...defaultDeps, ...patch } : { ...defaultDeps };
}

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------

interface ActiveCall {
  id: string;
  rings: number;
  ringTimer: unknown | null;
  noAnswerTimer: unknown | null;
  maxTimer: unknown | null;
}

const active = new Map<string, ActiveCall>();
let started = false;

function clearTimers(a: ActiveCall) {
  for (const k of ["ringTimer", "noAnswerTimer", "maxTimer"] as const) {
    if (a[k] !== null) {
      try {
        deps.clearTimeout(a[k]);
      } catch {
        /* ignore */
      }
      a[k] = null;
    }
  }
}

/** Ids of calls that are currently ringing or in progress. */
export function activeCallIds(): string[] {
  return [...active.keys()];
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

export function callConversationId(id: string): string {
  return `${CALL_CONVERSATION_PREFIX}${id}`;
}

/** Push notification for an incoming call. Exported for tests. */
export function ringPayload(call: Pick<CallRecord, "id" | "message">): PushPayload {
  const oneLine = call.message.replace(/\s+/g, " ").trim();
  const body = oneLine.length > PUSH_BODY_CHARS ? `${oneLine.slice(0, PUSH_BODY_CHARS - 1)}…` : oneLine;
  return { title: PUSH_TITLE, body, tag: "call", requireInteraction: true, sound: "ring", url: `/jarvis/?call=${encodeURIComponent(call.id)}` };
}

/** What JARVIS says first once the call is answered. */
export function openingLine(call: Pick<CallRecord, "message">): string {
  const m = call.message.replace(/\s+/g, " ").trim();
  if (!m) return "Hello.";
  return /[.!?…]$/.test(m) ? m : `${m}.`;
}

/**
 * Strip the [HANGUP] token (anywhere, any case) and report whether it was present.
 * Exported for tests.
 */
export function parseHangup(text: string): { reply: string; hangup: boolean } {
  const re = /\[\s*hang\s*-?\s*up\s*\]/gi;
  const hangup = re.test(text);
  const reply = text.replace(re, " ").replace(/\s+/g, " ").trim();
  return { reply, hangup };
}

export function durationSeconds(call: Pick<CallRecord, "answeredAt">, endedAt: number): number {
  if (!call.answeredAt) return 0;
  return Math.max(0, Math.round((endedAt - call.answeredAt) / 1000));
}

function announce(record: CallRecord, extra: Record<string, unknown> = {}) {
  try {
    deps.broadcast(record);
  } catch (e) {
    hostLog(SCOPE, "warn", "ws call broadcast failed", { error: e });
  }
  // core/bus.ts is typed for the known internal events; `call_changed` rides the
  // same emitter without widening that file (listeners subscribe by name).
  try {
    (bus as unknown as { emit: (type: string, payload: unknown) => void }).emit("call_changed", { call: record, ...extra });
  } catch {
    /* bus never throws */
  }
  hostLog(SCOPE, "info", `call ${record.id.slice(0, 8)} → ${record.status}`, extra);
}

function resolveBackend(requested: CallBackend | undefined, s: CallsSettings): CallBackend {
  const want = requested ?? s.backend;
  if (want === "twilio") hostLog(SCOPE, "warn", "Twilio backend is not implemented yet; using the PWA backend");
  return "pwa";
}

function getOrThrow(id: string): CallRecord {
  const call = mk2.getCall(String(id ?? "").trim());
  if (!call) throw new CallError(404, `unknown call "${id}"`);
  return call;
}

/** Final transition: clear timers, stamp ended_at/duration, broadcast. Idempotent on terminal calls. */
function finish(call: CallRecord, status: CallStatus, error: string | null = null, extra: Record<string, unknown> = {}): CallRecord {
  const a = active.get(call.id);
  if (a) {
    clearTimers(a);
    active.delete(call.id);
  }
  if (CALL_TERMINAL_STATUSES.has(call.status)) return call;
  const endedAt = deps.now();
  const updated = mk2.updateCall(call.id, { status, endedAt, durationSec: durationSeconds(call, endedAt), error }) ?? { ...call, status, endedAt, error };
  announce(updated, extra);
  return updated;
}

// ---------------------------------------------------------------------------
// ringing timers
// ---------------------------------------------------------------------------

async function pushRing(call: CallRecord, attempt: number) {
  try {
    if (deps.subscriptionCount() <= 0) {
      hostLog(SCOPE, "debug", "no push subscriptions; ringing over WS only", { call: call.id, attempt });
      return;
    }
    await deps.sendPush(ringPayload(call));
  } catch (e) {
    hostLog(SCOPE, "warn", "ring push failed", { call: call.id, attempt, error: e });
  }
}

function scheduleRing(a: ActiveCall) {
  a.ringTimer = deps.setTimeout(() => {
    a.ringTimer = null;
    const call = mk2.getCall(a.id);
    if (!call || call.status !== "ringing" || !active.has(a.id)) return;
    a.rings += 1;
    void pushRing(call, a.rings);
    if (a.rings < MAX_RERINGS) scheduleRing(a);
  }, RING_INTERVAL_MS);
}

function armRinging(call: CallRecord): ActiveCall {
  const a: ActiveCall = { id: call.id, rings: 0, ringTimer: null, noAnswerTimer: null, maxTimer: null };
  active.set(call.id, a);
  scheduleRing(a);
  a.noAnswerTimer = deps.setTimeout(() => {
    a.noAnswerTimer = null;
    const current = mk2.getCall(a.id);
    if (!current || current.status !== "ringing") return;
    finish(current, "no-answer", null, { reason: "no answer" });
  }, NO_ANSWER_MS);
  return a;
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

export interface PlaceCallOptions {
  message: string;
  urgency?: EventUrgency;
  /** Owner can talk back after the opening line (default true). */
  interactive?: boolean;
  /** Who asked: "ui" | "test" | "agent" | "pulse" | "channel" | "api" … (owner-initiated "ui"/"test" skip the enabled + quiet-hours gates). */
  source?: string;
  backend?: CallBackend;
}

export type PlaceCallResult = { ok: true; call: CallRecord } | { ok: false; reason: string; call?: CallRecord };

const OWNER_SOURCES: ReadonlySet<string> = new Set(["ui", "test"]);

/**
 * Ring the owner. Creates the row (status "ringing"), broadcasts it, pushes
 * "JARVIS is calling", re-rings every RING_INTERVAL_MS up to MAX_RERINGS and
 * gives up as "no-answer" after NO_ANSWER_MS. Returns {ok:false} when calls
 * are disabled, quiet hours apply (emits a `call.suppressed` event) or another
 * call is live (a "busy" row is recorded).
 */
export async function placeCall(opts: PlaceCallOptions): Promise<PlaceCallResult> {
  const message = String(opts.message ?? "").trim();
  if (!message) return { ok: false, reason: "message is empty" };
  const urgency: EventUrgency = opts.urgency === "low" || opts.urgency === "high" ? opts.urgency : "normal";
  const source = (opts.source ?? "api").trim() || "api";
  const ownerInitiated = OWNER_SOURCES.has(source);
  const s = deps.settings();

  if (!s.enabled && !ownerInitiated) {
    hostLog(SCOPE, "info", "call not placed: calls are disabled in settings", { source });
    return { ok: false, reason: "calls are disabled in settings" };
  }

  if (!ownerInitiated) {
    const quiet = await deps.isQuietHours();
    if (quiet && (urgency !== "high" || !s.allowDuringQuiet)) {
      hostLog(SCOPE, "info", "call suppressed by quiet hours", { source, urgency });
      try {
        deps.emitEvent({
          type: CALL_SUPPRESSED_EVENT_TYPE,
          title: `Call held back by quiet hours: ${message.slice(0, 120)}`,
          data: { message, urgency, source, allowDuringQuiet: s.allowDuringQuiet },
          source: SCOPE,
          urgency: "low",
          fingerprint: `${CALL_SUPPRESSED_EVENT_TYPE}:${message.slice(0, 200)}`,
        });
      } catch (e) {
        hostLog(SCOPE, "warn", "could not emit call.suppressed", { error: e });
      }
      return { ok: false, reason: "quiet hours" };
    }
  }

  const backend = resolveBackend(opts.backend, s);
  const startedAt = deps.now();
  const live = mk2.listActiveCalls().filter((c) => active.has(c.id));
  if (live.length) {
    const busy = mk2.createCall({ backend, status: "busy", message, urgency, interactive: opts.interactive !== false, startedAt, error: `another call is active (${live[0]!.id})` });
    const ended = mk2.updateCall(busy.id, { endedAt: startedAt, durationSec: 0 }) ?? busy;
    announce(ended, { source });
    return { ok: false, reason: "busy", call: ended };
  }

  const call = mk2.createCall({ backend, status: "ringing", message, urgency, interactive: opts.interactive !== false, startedAt });
  armRinging(call);
  announce(call, { source });
  await pushRing(call, 0);
  return { ok: true, call };
}

/** Owner picked up: "ringing" → "in-progress". Returns the opening line for the PWA to speak. */
export function answerCall(id: string): { call: CallRecord; opening: string } {
  const call = getOrThrow(id);
  if (call.status !== "ringing" && call.status !== "queued") throw new CallError(409, `call is ${call.status}`);
  const a = active.get(call.id) ?? { id: call.id, rings: 0, ringTimer: null, noAnswerTimer: null, maxTimer: null };
  clearTimers(a);
  active.set(call.id, a);
  const answeredAt = deps.now();
  const opening = openingLine(call);
  let updated = mk2.updateCall(call.id, { status: "in-progress", answeredAt }) ?? { ...call, status: "in-progress" as CallStatus, answeredAt };
  updated = mk2.appendCallTranscript(call.id, { role: "assistant", text: opening, at: answeredAt }) ?? updated;
  const maxMs = Math.max(1, Number(deps.settings().maxMinutes) || 5) * 60_000;
  a.maxTimer = deps.setTimeout(() => {
    a.maxTimer = null;
    const current = mk2.getCall(a.id);
    if (!current || current.status !== "in-progress") return;
    finish(current, "completed", null, { reason: "max duration reached" });
  }, maxMs);
  announce(updated);
  return { call: updated, opening };
}

/**
 * The owner said something: run one agent turn on `call:<id>` (channel "call",
 * plain text ≤ 600 chars) and return the spoken reply. `hangup` is true when
 * the agent closed the call with [HANGUP] (the call is then "completed").
 */
export async function sayToCall(id: string, text: string): Promise<{ reply: string; hangup: boolean; call: CallRecord }> {
  const call = getOrThrow(id);
  if (call.status !== "in-progress") throw new CallError(409, `call is ${call.status}`);
  const said = String(text ?? "").trim();
  if (!said) throw new CallError(400, "text is empty");
  mk2.appendCallTranscript(call.id, { role: "user", text: said, at: deps.now() });

  let reply = FALLBACK_REPLY;
  let hangup = false;
  try {
    const r = await deps.runTurn({
      conversationId: callConversationId(call.id),
      input: { text: said },
      channel: "call",
      extraGuidance: CALL_GUIDANCE,
      maxIterations: CALL_TURN_MAX_ITERATIONS,
    });
    if (r.status === "succeeded") {
      const parsed = parseHangup(r.text ?? "");
      hangup = parsed.hangup;
      reply = parsed.reply || (hangup ? GOODBYE_REPLY : FALLBACK_REPLY);
    } else {
      hostLog(SCOPE, "warn", `call turn ${r.status}`, { call: call.id, error: r.error });
    }
  } catch (e) {
    if ((e as Error)?.name === "ConversationBusyError") throw new CallError(409, "JARVIS is still replying");
    hostLog(SCOPE, "error", "call turn threw", { call: call.id, error: e });
  }

  let updated = mk2.appendCallTranscript(call.id, { role: "assistant", text: reply, at: deps.now() }) ?? mk2.getCall(call.id) ?? call;
  if (hangup) updated = finish(updated, "completed", null, { reason: "agent hung up" });
  return { reply, hangup, call: updated };
}

/** Owner tapped Decline while ringing. */
export function declineCall(id: string): CallRecord {
  const call = getOrThrow(id);
  if (CALL_TERMINAL_STATUSES.has(call.status)) return call;
  if (call.status === "in-progress") return finish(call, "completed", null, { reason: "declined mid-call" });
  return finish(call, "declined", null, { reason: "declined" });
}

/**
 * End a call: in-progress → "completed"; still ringing → "declined" (cancelled
 * before pickup); `reason` starting with "error" → "failed" with the reason stored.
 */
export function hangupCall(id: string, reason?: string): CallRecord {
  const call = getOrThrow(id);
  if (CALL_TERMINAL_STATUSES.has(call.status)) return call;
  const why = (reason ?? "").trim();
  if (/^error\b/i.test(why)) return finish(call, "failed", why, { reason: why });
  if (call.status === "in-progress") return finish(call, "completed", null, { reason: why || "hung up" });
  return finish(call, "declined", null, { reason: why || "cancelled before answer" });
}

/** Mark a call failed with an error message (push backend errors, restarts). */
export function failCall(id: string, error: string): CallRecord {
  const call = getOrThrow(id);
  return finish(call, "failed", error, { reason: error });
}

export function getCall(id: string): CallRecord {
  return getOrThrow(id);
}

export function listCalls(limit = 50): CallRecord[] {
  return mk2.listCalls({ limit });
}

/** Short self-test call (POST /api/calls/test). */
export function placeTestCall(): Promise<PlaceCallResult> {
  return placeCall({ message: TEST_CALL_MESSAGE, urgency: "normal", interactive: true, source: "test" });
}

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

/** Rows left live by a previous process cannot be answered any more: fail them. */
function failStaleCalls(error: string): number {
  let n = 0;
  for (const c of mk2.listActiveCalls()) {
    if (active.has(c.id)) continue;
    finish(c, "failed", error, { reason: error });
    n++;
  }
  return n;
}

export async function startCalls(): Promise<void> {
  if (started) return;
  started = true;
  const n = failStaleCalls("daemon restarted");
  if (n) hostLog(SCOPE, "info", `failed ${n} stale call${n === 1 ? "" : "s"} from a previous run`);
  hostLog(SCOPE, "info", "calls module ready (pwa backend)");
}

export async function stopCalls(): Promise<void> {
  for (const id of [...active.keys()]) {
    const c = mk2.getCall(id);
    if (c) finish(c, "failed", "daemon stopped", { reason: "daemon stopped" });
    else active.delete(id);
  }
  started = false;
}

/** Test hook: clear timers + in-memory state (rows are left to the caller). */
export function __resetCallsForTests(): void {
  for (const a of active.values()) clearTimers(a);
  active.clear();
  started = false;
}
