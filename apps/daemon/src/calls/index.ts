// Calls module (docs/MK2-API.md "Calls") — the `pwa` and `bland` backends.
//
// pwa (free): JARVIS "calls" the owner by ringing the installed Control Center
// PWA: a web push ("JARVIS is calling", requireInteraction) plus the WS global
// `call` event carrying the CallRecord. The page shows an incoming-call sheet;
// Answer → POST /api/calls/:id/answer (we return the opening line, the page
// speaks it through /api/voice/tts); then a live loop: mic → POST
// /api/calls/:id/say → agent turn on conversation `call:<id>` → spoken reply,
// until the agent emits the [HANGUP] token, the owner hangs up, or maxMinutes
// elapses. Nothing here synthesises audio: the PWA owns playback.
//
// bland (paid, ./bland.ts): a real phone call to calls.ownerPhone through
// Bland.ai; Bland's hosted agent speaks the alert as JARVIS and the daemon polls
// the call until it ends (no webhook — the daemon is local). Guarded by a
// balance check, hourly/daily rate limits, a single-call rule and, for automatic
// sources, urgency "high"; when it cannot dial it falls back to the pwa ring and
// tells the owner why. "auto" means bland when the bland.apiKey secret is set,
// else pwa. The Twilio backend is accepted in settings but not implemented —
// "twilio" resolves to "pwa" with a warning.
//
// Boot contract (mk2/boot.ts): startCalls() / stopCalls().
// Pulse's quiet hours are consulted through a dynamic import of ../pulse with a
// safe fallback — this module never edits pulse/**.
import type { JarvisEventInput } from "@jarvis/core";
import type { CallBackend, CallRecord, CallStatus, EventUrgency } from "@jarvis/shared";
import { CALL_CONVERSATION_PREFIX, CALL_GLOBAL_KIND, CALL_SUPPRESSED_EVENT_TYPE, CALL_TERMINAL_STATUSES } from "@jarvis/shared";
import { plainText } from "../channels/text";
import { bus } from "../core/bus";
import { emitEvent, getSecretSafe, hostLog } from "../core/host";
import * as repo from "../db/repo";
import * as mk2 from "../db/repo-mk2";
import type { PushPayload } from "../push";
import { readCallsSettings, type CallsSettings } from "../server/routes/settings";
import { hub } from "../server/ws";
import {
  BLAND_LOW_BALANCE,
  BLAND_POLL_INTERVAL_MS,
  BLAND_SECRET_KEY,
  BLAND_USD_PER_MINUTE,
  blandBalance,
  blandFetchCall,
  blandMaxMinutes,
  mapBlandCall,
  placeBlandCall,
  type BlandCallMapping,
  type BlandHttp,
} from "./bland";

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
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** Polls a "completed" Bland call may wait for its summary/transcript (written a few seconds after hang-up). */
const BLAND_SETTLE_POLLS = 3;
/** Extra minutes past the call's max duration before polling gives up. */
const BLAND_DEADLINE_GRACE_MIN = 2;
/** Internal setting (epoch ms): last low-balance notice, so it goes out at most daily. */
const BLAND_LOW_BALANCE_NOTIFIED_KEY = "calls.bland.lowBalanceNotifiedAt";
const BLAND_IN_APP_ERROR = "this is a phone call placed through Bland; it cannot be answered or ended from the app";
const NOTICE_ALERT_CHARS = 300;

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
  /** The Bland API key (encrypted secret `bland.apiKey`); null when unset. */
  blandApiKey(): string | null;
  /** HTTP for the Bland backend. */
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** A plain one-line notice to the owner (Pulse delivery). Never throws. */
  notify(text: string): Promise<void>;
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
  blandApiKey: () => getSecretSafe(BLAND_SECRET_KEY),
  fetch: async (url, init) => {
    // A Bland POST rings a real phone and costs money: no test may reach the network by accident.
    if (process.env.NODE_ENV === "test") throw new Error("Bland network access is disabled under test");
    return fetch(url, init);
  },
  notify: async (text) => {
    try {
      const { deliverNotification } = await import("../pulse/engine");
      await deliverNotification({ text, urgency: "normal", source: SCOPE });
    } catch (e) {
      hostLog(SCOPE, "warn", "could not deliver a calls notice", { error: e });
    }
  },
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
  /** Bland status poll. */
  pollTimer: unknown | null;
  /** Bland calls only: polling deadline + polls spent waiting for the post-call notes. */
  bland?: { deadline: number; maxMinutes: number; settlePolls: number };
}

const active = new Map<string, ActiveCall>();
let started = false;
/**
 * Set synchronously right after the busy check while a Bland call is being
 * placed (balance GET + POST are awaited before the row is registered in
 * `active`), so a concurrent placeCall sees "busy" instead of dialling twice.
 */
let blandPlacing = false;

function newActive(id: string): ActiveCall {
  return { id, rings: 0, ringTimer: null, noAnswerTimer: null, maxTimer: null, pollTimer: null };
}

function clearTimers(a: ActiveCall) {
  for (const k of ["ringTimer", "noAnswerTimer", "maxTimer", "pollTimer"] as const) {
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
  // The WS global `call` event makes the Control Center open its incoming-call
  // Answer/Decline sheet for any ringing record (control-center CallSheet.tsx).
  // A Bland call rings the owner's real phone and cannot be answered in the app,
  // so it never goes out on the WS; the bus event and the log line still fire.
  if (record.backend !== "bland") {
    try {
      deps.broadcast(record);
    } catch (e) {
      hostLog(SCOPE, "warn", "ws call broadcast failed", { error: e });
    }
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

/**
 * The backend a call would use: "bland" (explicitly, or via "auto") only when the
 * Bland key exists; "twilio" is not implemented and falls back to "pwa". Pure.
 */
export function resolveBackend(requested: CallsSettings["backend"] | undefined, s: CallsSettings, hasBlandKey: boolean): CallBackend {
  const want = requested ?? s.backend;
  if (want === "bland" || want === "auto") return hasBlandKey ? "bland" : "pwa";
  return "pwa";
}

function chooseBackend(requested: CallBackend | undefined, s: CallsSettings): CallBackend {
  const want = requested ?? s.backend;
  const backend = resolveBackend(requested, s, !!deps.blandApiKey());
  if (want === "twilio") hostLog(SCOPE, "warn", "Twilio backend is not implemented yet; using the PWA backend");
  else if (want === "bland" && backend !== "bland") hostLog(SCOPE, "warn", "Bland backend selected but the bland.apiKey secret is missing; using the PWA backend");
  return backend;
}

function blandHttp(): BlandHttp {
  return { fetch: (url, init) => deps.fetch(url, init), apiKey: () => deps.blandApiKey() };
}

/** Fire-and-forget owner notice; never throws. */
function notice(text: string): void {
  try {
    void deps.notify(text).catch((e) => hostLog(SCOPE, "warn", "calls notice failed", { error: e }));
  } catch (e) {
    hostLog(SCOPE, "warn", "calls notice failed", { error: e });
  }
}

function clipText(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Bland calls cannot be driven from the app while live (terminal ones behave as before). */
function refuseLiveBland(call: CallRecord): void {
  if (call.backend === "bland" && !CALL_TERMINAL_STATUSES.has(call.status)) throw new CallError(409, BLAND_IN_APP_ERROR);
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
  const a = newActive(call.id);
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
// Bland polling (no webhook: the daemon is local)
// ---------------------------------------------------------------------------

function scheduleBlandPoll(a: ActiveCall) {
  a.pollTimer = deps.setTimeout(() => {
    a.pollTimer = null;
    void pollBland(a).catch((e) => hostLog(SCOPE, "warn", "Bland poll threw", { call: a.id, error: e }));
  }, BLAND_POLL_INTERVAL_MS);
}

async function pollBland(a: ActiveCall): Promise<void> {
  const call = mk2.getCall(a.id);
  if (!call || !a.bland || active.get(a.id) !== a || CALL_TERMINAL_STATUSES.has(call.status)) return;
  if (deps.now() >= a.bland.deadline) {
    finish(call, "failed", `no final status from Bland after ${a.bland.maxMinutes + BLAND_DEADLINE_GRACE_MIN} min`, { reason: "poll deadline" });
    checkBlandBalance();
    return;
  }
  const r = await blandFetchCall(blandHttp(), call.providerCallId ?? "");
  if (active.get(a.id) !== a) return; // finished meanwhile (stopCalls, failCall)
  if (!r.ok) {
    hostLog(SCOPE, "debug", "Bland status poll failed; retrying", { call: a.id, error: r.error });
    scheduleBlandPoll(a);
    return;
  }
  const m = mapBlandCall(r.details, deps.now());
  const current = mk2.getCall(a.id) ?? call;
  if (m.terminal) {
    // Bland writes the summary/transcript a few seconds after hang-up: give it a few polls.
    const notesPending = m.status === "completed" && !m.summary && !m.transcript.length && a.bland.settlePolls < BLAND_SETTLE_POLLS;
    if (!notesPending) {
      finishBland(current, m);
      return;
    }
    a.bland.settlePolls += 1;
  } else if (m.status === "in-progress" && current.status === "ringing") {
    const answeredAt = deps.now();
    announce(mk2.updateCall(a.id, { status: "in-progress", answeredAt }) ?? { ...current, status: "in-progress", answeredAt });
  }
  scheduleBlandPoll(a);
}

/** Final transition of a Bland call from its polled details. */
function finishBland(call: CallRecord, m: BlandCallMapping): CallRecord {
  const a = active.get(call.id);
  if (a) {
    clearTimers(a);
    active.delete(call.id);
  }
  if (CALL_TERMINAL_STATUSES.has(call.status)) return call;
  const endedAt = deps.now();
  const durationSec = m.durationSec ?? durationSeconds(call, endedAt);
  const answeredAt = call.answeredAt ?? (m.status === "completed" && m.durationSec !== null ? endedAt - m.durationSec * 1000 : null);
  mk2.setCallTranscript(call.id, m.transcript);
  const patch = { status: m.status, endedAt, durationSec, answeredAt, summary: m.summary, error: m.error };
  const updated = mk2.updateCall(call.id, patch) ?? { ...call, ...patch, transcript: m.transcript };
  announce(updated, { reason: m.voicemail ? "voicemail" : `bland ${m.status}` });
  checkBlandBalance();
  return updated;
}

/** After a Bland call: warn the owner (at most daily) when the balance runs low. Fire-and-forget. */
function checkBlandBalance(): void {
  void (async () => {
    const r = await blandBalance(blandHttp());
    if (!r.ok || r.balance >= BLAND_LOW_BALANCE) return;
    const now = deps.now();
    const last = Number(repo.getSetting<unknown>(BLAND_LOW_BALANCE_NOTIFIED_KEY, 0)) || 0;
    if (now - last < DAY_MS) return;
    repo.setSetting(BLAND_LOW_BALANCE_NOTIFIED_KEY, now);
    const minutes = Math.floor(r.balance / BLAND_USD_PER_MINUTE);
    notice(
      `Bland balance is low: $${r.balance.toFixed(2)} left (about ${minutes} min of calls at ~$${BLAND_USD_PER_MINUTE.toFixed(2)}/min). Top up at app.bland.ai to keep phone alerts working.`,
    );
  })().catch((e) => hostLog(SCOPE, "debug", "Bland low-balance check failed", { error: e }));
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
  /** Why this call must break through a no-call window (calls.holdWindows). Honoured only with urgency "high"; logged. */
  breakThrough?: string;
}

/** `note` is set when the call went out another way than asked (Bland → PWA fallback). */
export type PlaceCallResult = { ok: true; call: CallRecord; note?: string } | { ok: false; reason: string; call?: CallRecord };

const OWNER_SOURCES: ReadonlySet<string> = new Set(["ui", "test"]);
/** Sources that may dial Bland at any urgency; every other source needs urgency "high". */
const BLAND_ANY_URGENCY_SOURCES: ReadonlySet<string> = new Set(["ui", "test", "agent", "protocol"]);

interface Placement {
  message: string;
  urgency: EventUrgency;
  interactive: boolean;
  source: string;
  startedAt: number;
}

/**
 * Ring the owner. PWA: creates the row (status "ringing"), broadcasts it, pushes
 * "JARVIS is calling", re-rings every RING_INTERVAL_MS up to MAX_RERINGS and
 * gives up as "no-answer" after NO_ANSWER_MS. Bland: dials calls.ownerPhone and
 * polls the call (see placeViaBland). Returns {ok:false} when calls are
 * disabled, quiet hours apply (emits a `call.suppressed` event), another call
 * is live or being placed (a "busy" row is recorded) or a Bland rate limit is hit.
 */
/** A weekly window in local time when no automatic call may ring (e.g. school). days: 0=Sun..6=Sat; start/end "HH:MM", end exclusive. */
export interface CallHoldWindow { days: number[]; start: string; end: string }

function hhmm(v: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** The hold window covering `at` (local time), or null. Pure; exported for tests. */
export function activeHoldWindow(at: Date, windows: unknown): CallHoldWindow | null {
  if (!Array.isArray(windows)) return null;
  const day = at.getDay();
  const mins = at.getHours() * 60 + at.getMinutes();
  for (const w of windows as CallHoldWindow[]) {
    if (!w || !Array.isArray(w.days) || !w.days.includes(day)) continue;
    const a = hhmm(w.start), b = hhmm(w.end);
    if (a !== null && b !== null && mins >= a && mins < b) return w;
  }
  return null;
}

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
    // calls.holdWindows: the owner's hard no-call windows (e.g. school hours). Every urgency is held; the message goes out as a notification instead.
    const hold = activeHoldWindow(new Date(deps.now()), repo.getSetting<unknown>("calls.holdWindows", []));
    const breakThrough = String(opts.breakThrough ?? "").trim();
    if (hold && urgency === "high" && breakThrough.length >= 10) {
      hostLog(SCOPE, "info", "call breaks through a no-call window", { source, window: `${hold.start}-${hold.end}`, reason: breakThrough.slice(0, 300) });
    } else if (hold) {
      hostLog(SCOPE, "info", "call held: inside a no-call window", { source, urgency, window: `${hold.start}-${hold.end}` });
      try {
        deps.emitEvent({
          type: CALL_SUPPRESSED_EVENT_TYPE,
          title: `Call held back (no-call hours ${hold.start}-${hold.end}): ${message.slice(0, 120)}`,
          data: { message, urgency, source, holdWindow: hold },
          source: SCOPE,
          urgency: "low",
          fingerprint: `${CALL_SUPPRESSED_EVENT_TYPE}:${message.slice(0, 200)}`,
        });
      } catch (e) {
        hostLog(SCOPE, "warn", "could not emit call.suppressed", { error: e });
      }
      await deps.notify(`Call held (no-call hours): ${message.slice(0, 300)}`);
      return { ok: false, reason: `no-call hours (${hold.start}-${hold.end}); sent as a notification instead` };
    }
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

  let backend = chooseBackend(opts.backend, s);
  if (backend === "bland" && urgency !== "high" && !BLAND_ANY_URGENCY_SOURCES.has(source)) {
    hostLog(SCOPE, "debug", "Bland is reserved for high urgency from this source; ringing the PWA", { source, urgency });
    backend = "pwa";
  }
  const startedAt = deps.now();
  const interactive = opts.interactive !== false;
  const live = mk2.listActiveCalls().filter((c) => active.has(c.id));
  if (live.length || blandPlacing) {
    const error = live.length ? `another call is active (${live[0]!.id})` : "another call is being placed";
    const busy = mk2.createCall({ backend, status: "busy", message, urgency, interactive, startedAt, error });
    const ended = mk2.updateCall(busy.id, { endedAt: startedAt, durationSec: 0 }) ?? busy;
    announce(ended, { source });
    return { ok: false, reason: "busy", call: ended };
  }

  const p: Placement = { message, urgency, interactive, source, startedAt };
  if (backend !== "bland") return ringPwa(p);
  blandPlacing = true; // no await between the busy check and here
  try {
    return await placeViaBland(p, s);
  } finally {
    blandPlacing = false;
  }
}

/** The PWA ring: row, ringing timers, WS broadcast, first push. Also the Bland fallback. */
async function ringPwa(p: Placement): Promise<{ ok: true; call: CallRecord }> {
  const call = mk2.createCall({ backend: "pwa", status: "ringing", message: p.message, urgency: p.urgency, interactive: p.interactive, startedAt: p.startedAt });
  armRinging(call);
  announce(call, { source: p.source });
  await pushRing(call, 0);
  return { ok: true, call };
}

function blandRateLimit(s: CallsSettings, now: number): string | null {
  const windows = [
    { ms: HOUR_MS, label: "hour", setting: "maxPerHour", max: s.bland.maxPerHour },
    { ms: DAY_MS, label: "24 hours", setting: "maxPerDay", max: s.bland.maxPerDay },
  ] as const;
  for (const w of windows) {
    const n = mk2.countCalls({ backend: "bland", since: now - w.ms, excludeStatuses: ["busy"] });
    if (n >= w.max) return `Bland rate limit reached: ${n} calls in the last ${w.label} (calls.bland.${w.setting} = ${w.max})`;
  }
  return null;
}

/**
 * Bland path: rate limits (refuse, no fallback) → balance check + POST → row +
 * polling. When Bland cannot dial (no key, low/unverified balance, failed
 * request) the PWA is rung instead and the owner gets a one-line notice.
 */
async function placeViaBland(p: Placement, s: CallsSettings): Promise<PlaceCallResult> {
  const limited = blandRateLimit(s, p.startedAt);
  if (limited) {
    hostLog(SCOPE, "info", `call not placed: ${limited}`, { source: p.source });
    return { ok: false, reason: limited };
  }

  const r = await placeBlandCall(
    { message: p.message, urgency: p.urgency, interactive: p.interactive },
    { http: blandHttp(), settings: s, firstSentence: `JARVIS here, sir. ${openingLine({ message: p.message })}` },
  );

  if (!r.ok) {
    if (r.kind === "request_failed") {
      // Recorded as a Bland attempt (it counts toward the rate limits): a timed-out POST may still have dialled.
      const failed = mk2.createCall({ backend: "bland", status: "failed", to: s.ownerPhone, message: p.message, urgency: p.urgency, interactive: p.interactive, startedAt: p.startedAt, error: r.reason });
      announce(mk2.updateCall(failed.id, { endedAt: deps.now(), durationSec: 0 }) ?? failed, { source: p.source });
    }
    hostLog(SCOPE, "warn", `Bland call not placed (${r.kind}); ringing the PWA instead`, { reason: r.reason });
    notice(`Phone call not placed: ${r.reason}. Rang the Control Center instead. Alert: ${clipText(p.message, NOTICE_ALERT_CHARS)}`);
    const rung = await ringPwa({ ...p, startedAt: deps.now() });
    return { ...rung, note: `The phone call was not placed (${r.reason}); the Control Center PWA was rung instead.` };
  }

  const call = mk2.createCall({ backend: "bland", status: "ringing", to: r.to, message: p.message, urgency: p.urgency, interactive: p.interactive, startedAt: p.startedAt, providerCallId: r.callId });
  const a = newActive(call.id);
  a.bland = { deadline: p.startedAt + (r.maxMinutes + BLAND_DEADLINE_GRACE_MIN) * 60_000, maxMinutes: r.maxMinutes, settlePolls: 0 };
  active.set(call.id, a);
  announce(call, { source: p.source, maxMinutes: r.maxMinutes });
  scheduleBlandPoll(a);
  return { ok: true, call };
}

/** Owner picked up: "ringing" → "in-progress". Returns the opening line for the PWA to speak. */
export function answerCall(id: string): { call: CallRecord; opening: string } {
  const call = getOrThrow(id);
  refuseLiveBland(call);
  if (call.status !== "ringing" && call.status !== "queued") throw new CallError(409, `call is ${call.status}`);
  const a = active.get(call.id) ?? newActive(call.id);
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
  refuseLiveBland(call);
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
  refuseLiveBland(call);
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
  refuseLiveBland(call);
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

/** Short self-test call (POST /api/calls/test) through the resolved backend (a real Bland call when that is active). */
export function placeTestCall(): Promise<PlaceCallResult> {
  return placeCall({ message: TEST_CALL_MESSAGE, urgency: "normal", interactive: true, source: "test" });
}

export const HIGH_URGENCY_DEDUPE_MS = 10 * 60_000;
const HIGH_URGENCY_MESSAGE_CHARS = 600;

const sameAlert = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** calls.onHighUrgency: ring the owner for a delivered high-urgency notification. Never throws. */
export async function callForHighUrgency(input: { text: string; source?: string }): Promise<PlaceCallResult> {
  try {
    const s = deps.settings();
    if (!s.enabled) return { ok: false, reason: "calls are disabled in settings" };
    if (!s.onHighUrgency) return { ok: false, reason: "calls.onHighUrgency is off" };
    const message = clipText(plainText(String(input.text ?? "")), HIGH_URGENCY_MESSAGE_CHARS);
    if (!message) return { ok: false, reason: "message is empty" };
    const since = deps.now() - HIGH_URGENCY_DEDUPE_MS;
    const key = sameAlert(message);
    if (mk2.listCalls({ limit: 50 }).some((c) => c.startedAt > since && c.status !== "busy" && sameAlert(c.message) === key)) {
      hostLog(SCOPE, "info", "high-urgency call skipped: duplicate", { source: input.source });
      return { ok: false, reason: "duplicate of a call placed in the last 10 minutes" };
    }
    return await placeCall({ message, urgency: "high", interactive: true, source: "notify" });
  } catch (e) {
    hostLog(SCOPE, "warn", "high-urgency call failed", { source: input.source, error: e });
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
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
  const s = deps.settings();
  hostLog(SCOPE, "info", `calls module ready (${resolveBackend(undefined, s, !!deps.blandApiKey())} backend)`);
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
  blandPlacing = false;
}
