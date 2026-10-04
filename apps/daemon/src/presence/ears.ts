// The Mac ears: wake word + ambient listening (roadmap "make JARVIS feel alive").
//
//   Swift helper (helper/jarvis-ears.swift; compiled on first use with swiftc -O
//   into <DATA_DIR>/bin/jarvis-ears) → JSON lines → UtteranceSegmenter (wake word,
//   capture until ~1.2 s silence or 12 s) → handleInbound({channel:"mac-ears"}) →
//   speak(reply) → back to listening.
//
//   • Wake → short in-code chime (settings presence.chime), any current speech stops.
//   • "stop" / "never mind" cancels the running turn and the speech.
//   • While the Mac speaks the recogniser is paused (it must not hear itself) —
//     unless the barge-in gate sees a clearly louder onset: then speech stops, the
//     recogniser resumes and the next words are the command.
//   • Settings presence.* live in the settings table (PRESENCE_DEFAULTS).
//   • Linux / JARVIS_PLATFORM_OVERRIDE=linux: unsupported, status explains why.
//
// Boot contract (mk2/boot.ts): startPresence() / stopPresence(), after 'voice'.
import fs from "node:fs";
import path from "node:path";
import {
  EARS_CHANNEL,
  PRESENCE_DEFAULTS,
  PRESENCE_GLOBAL_KIND,
  PresenceSettings,
  type PermissionState,
  type PresenceEarsState,
  type PresenceHelperStatus,
  type PresenceSettingsUpdate,
  type PresenceState,
  type PresenceStatus,
  type PresenceTestResult,
  OnsetDetector,
  UtteranceSegmenter,
  type SegmenterEvent,
} from "@jarvis/shared";
import { DATA_DIR } from "../config";
import * as repo from "../db/repo";
import { hostLog } from "../core/host";
import { hub } from "../server/ws";
import { chimeWav, isMac, platform, playRawWav, speak, stopSpeaking, subscribeSpeaking, which } from "../voice";
import { warmAcks } from "../voice/ack";
import { BargeInGate } from "./barge";
import { LineSplitter, helperCommand, parseHelperLine, type HelperEvent } from "./helper-protocol";

const SCOPE = "presence";

export const HELPER_SOURCE = path.join(import.meta.dir, "helper", "jarvis-ears.swift");
export const HELPER_PLIST = path.join(import.meta.dir, "helper", "Info.plist");
export const HELPER_BIN_DIR = path.join(DATA_DIR, "bin");
export const HELPER_BIN = path.join(HELPER_BIN_DIR, "jarvis-ears");
/** Level sample interval requested from the helper. */
export const LEVEL_MS = 100;
/** Segmenter clock. */
const TICK_MS = 120;
const RESTART_BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000];
const HEARING_BROADCAST_MIN_MS = 150;
export const TEST_LINE = "Listening, sir.";
export const TEST_WINDOW_MS = 3000;

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------

function getSetting<T>(key: string, fallback: T): T {
  try {
    const v = repo.getSetting<T | null>(key, null);
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

export function readPresenceSettings(): PresenceSettings {
  const raw = {
    enabled: getSetting<unknown>("presence.enabled", PRESENCE_DEFAULTS.enabled),
    wakeWord: getSetting<unknown>("presence.wakeWord", PRESENCE_DEFAULTS.wakeWord),
    chime: getSetting<unknown>("presence.chime", PRESENCE_DEFAULTS.chime),
    bargeInCancels: getSetting<unknown>("presence.bargeInCancels", PRESENCE_DEFAULTS.bargeInCancels),
  };
  const parsed = PresenceSettings.safeParse(raw);
  if (parsed.success) return parsed.data;
  // Repair field by field (a corrupt value must not take the whole block down).
  const out: PresenceSettings = { ...PRESENCE_DEFAULTS };
  for (const k of Object.keys(PRESENCE_DEFAULTS) as (keyof PresenceSettings)[]) {
    const one = PresenceSettings.shape[k].safeParse(raw[k]);
    if (one.success) (out as Record<string, unknown>)[k] = one.data;
  }
  return out;
}

/** Persist a validated patch; (re)starts or stops the ears to match. Returns the new settings. */
export async function applyPresenceSettings(patch: PresenceSettingsUpdate): Promise<PresenceSettings> {
  const before = readPresenceSettings();
  if (patch.enabled !== undefined) repo.setSetting("presence.enabled", patch.enabled);
  if (patch.wakeWord !== undefined) repo.setSetting("presence.wakeWord", patch.wakeWord.trim());
  if (patch.chime !== undefined) repo.setSetting("presence.chime", patch.chime);
  if (patch.bargeInCancels !== undefined) repo.setSetting("presence.bargeInCancels", patch.bargeInCancels);
  const after = readPresenceSettings();
  if (booted) {
    if (after.enabled && !rt) await startEars();
    else if (!after.enabled && rt) await stopEars("disabled");
    else if (rt && after.wakeWord !== before.wakeWord) rt.segmenter = newSegmenter(after.wakeWord);
  }
  return after;
}

// ---------------------------------------------------------------------------
// dependencies (swappable for tests)
// ---------------------------------------------------------------------------

export interface HelperChild {
  stdout: AsyncIterable<Uint8Array>;
  stderr?: AsyncIterable<Uint8Array> | null;
  exited: Promise<number>;
  write(line: string): void;
  kill(): void;
  pid?: number;
}

export interface EarsDeps {
  now(): number;
  spawnHelper(bin: string, args: string[]): HelperChild;
  compile(src: string, plist: string, out: string): Promise<{ ok: boolean; error?: string; ms: number }>;
  speak(text: string): Promise<unknown>;
  stopSpeaking(): number;
  playChime(kind: "wake" | "stop"): Promise<unknown>;
  handleInbound(text: string): Promise<string>;
  /** Cancel the turn on the ears' active conversation; true when one was running. */
  cancelActiveTurn(): Promise<boolean>;
  subscribeSpeaking(fn: (speaking: boolean) => void): () => void;
  broadcast(state: PresenceState): void;
  /** Deferred warm-up of the acknowledgement cache (never throws). */
  warmAcks(): Promise<unknown>;
}

async function* iterate(stream: ReadableStream<Uint8Array> | null | undefined): AsyncIterable<Uint8Array> {
  if (!stream) return;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

const defaultDeps: EarsDeps = {
  now: () => Date.now(),
  spawnHelper: (bin, args) => {
    const proc = Bun.spawn([bin, ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const sink = proc.stdin as unknown as { write(d: string): unknown; flush?(): unknown; end?(): unknown };
    return {
      stdout: iterate(proc.stdout),
      stderr: iterate(proc.stderr),
      exited: proc.exited,
      pid: proc.pid,
      write: (line) => {
        try {
          sink.write(line);
          sink.flush?.();
        } catch {
          /* child gone */
        }
      },
      kill: () => {
        try {
          proc.kill();
        } catch {
          /* already gone */
        }
      },
    };
  },
  compile: async (src, plist, out) => {
    const t0 = Date.now();
    const swiftc = which("swiftc");
    if (!swiftc) return { ok: false, error: "swiftc not found — install the Xcode Command Line Tools (xcode-select --install)", ms: 0 };
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const tmp = `${out}.tmp-${process.pid}`;
    const proc = Bun.spawn([swiftc, "-O", "-o", tmp, src, "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist", "-Xlinker", plist], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), 300_000);
    const code = await proc.exited;
    clearTimeout(timer);
    if (code !== 0) {
      const err = await new Response(proc.stderr).text().catch(() => "");
      await fs.promises.unlink(tmp).catch(() => {});
      return { ok: false, error: `swiftc exited ${code}: ${err.trim().split("\n").slice(-6).join(" | ").slice(0, 600)}`, ms: Date.now() - t0 };
    }
    await fs.promises.rename(tmp, out);
    await fs.promises.chmod(out, 0o755).catch(() => {});
    return { ok: true, ms: Date.now() - t0 };
  },
  speak: (text) => speak(text),
  stopSpeaking: () => stopSpeaking(),
  playChime: (kind) => playRawWav(kind === "wake" ? chimeWav({ ms: 120, freq: 880 }) : chimeWav({ ms: 90, freq: 660, single: true }), { timeoutMs: 2000 }),
  handleInbound: async (text) => {
    const agent = await import("../agent");
    return agent.handleInbound({ channel: EARS_CHANNEL, senderId: "owner", senderName: "Owner", text, canApprove: true });
  },
  cancelActiveTurn: async () => {
    const agent = await import("../agent");
    const id = agent.getActiveConversation(EARS_CHANNEL);
    return agent.cancelTurn(id);
  },
  subscribeSpeaking: (fn) => subscribeSpeaking((v) => fn(v)),
  broadcast: (state) => hub.global(PRESENCE_GLOBAL_KIND, state),
  warmAcks: () => warmAcks().catch(() => 0),
};

let deps: EarsDeps = { ...defaultDeps };

/** Test hook: override dependencies (null restores). */
export function _setEarsDepsForTests(patch: Partial<EarsDeps> | null): void {
  deps = patch ? { ...defaultDeps, ...patch } : { ...defaultDeps };
}

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------

interface Runtime {
  child: HelperChild | null;
  segmenter: UtteranceSegmenter;
  /** Energy detector for the test window / "heard speech" flag while listening. */
  onset: OnsetDetector;
  /** Set while JARVIS speaks: recogniser paused; louder onset = barge-in. */
  barge: BargeInGate | null;
  speaking: boolean;
  muted: boolean;
  tick: ReturnType<typeof setInterval> | null;
  unsubscribeSpeaking: (() => void) | null;
  restarts: number;
  stopping: boolean;
  startedAt: number;
  levelListeners: Set<(rms: number, at: number) => void>;
  transcriptListeners: Set<(text: string) => void>;
}

let rt: Runtime | null = null;
let booted = false;
let lastError: string | null = null;
let helperError: string | null = null;
let compiling = false;
let permissions: { microphone: PermissionState; speech: PermissionState; onDevice: boolean | null } = { microphone: "unknown", speech: "unknown", onDevice: null };
let level: number | null = null;
let state: PresenceState = { state: "off", heard: null, lastUtterance: null, at: Date.now() };
let lastHearingBroadcast = 0;
let turnInFlight = false;

function setState(next: Partial<PresenceState> & { state?: PresenceEarsState }, opts: { force?: boolean } = {}) {
  const at = deps.now();
  const merged: PresenceState = { ...state, ...next, at };
  const hearingOnly = next.state === undefined && next.heard !== undefined && next.lastUtterance === undefined;
  if (hearingOnly && !opts.force && at - lastHearingBroadcast < HEARING_BROADCAST_MIN_MS) {
    state = merged;
    return;
  }
  const changed = merged.state !== state.state || merged.heard !== state.heard || merged.lastUtterance !== state.lastUtterance;
  state = merged;
  if (!changed && !opts.force) return;
  if (hearingOnly) lastHearingBroadcast = at;
  try {
    deps.broadcast(state);
  } catch (e) {
    hostLog(SCOPE, "debug", "broadcast failed", { error: e });
  }
}

function newSegmenter(wakeWord: string): UtteranceSegmenter {
  return new UtteranceSegmenter({ wakeWord, silenceMs: 1200, maxMs: 12_000, idleAfterWakeMs: 6000 });
}

export const isEarsRunning = (): boolean => rt !== null && !rt.stopping;
export const presenceState = (): PresenceState => state;

// ---------------------------------------------------------------------------
// helper binary
// ---------------------------------------------------------------------------

export function helperStatus(): PresenceHelperStatus {
  let compiled = false;
  try {
    compiled = fs.existsSync(HELPER_BIN) && fs.statSync(HELPER_BIN).mtimeMs >= fs.statSync(HELPER_SOURCE).mtimeMs;
  } catch {
    compiled = false;
  }
  return { sourcePath: HELPER_SOURCE, binaryPath: HELPER_BIN, compiled, compiling, swiftc: which("swiftc") !== null, error: helperError };
}

let compileInflight: Promise<boolean> | null = null;

/** Compile the helper when missing or older than its source. Resolves true when a binary is ready. */
export function ensureHelperCompiled(): Promise<boolean> {
  if (!isMac()) {
    helperError = `ambient listening needs macOS (running on ${platform()})`;
    return Promise.resolve(false);
  }
  if (helperStatus().compiled) return Promise.resolve(true);
  if (compileInflight) return compileInflight;
  compiling = true;
  compileInflight = (async () => {
    hostLog(SCOPE, "info", "compiling the ears helper (swiftc -O)…");
    const r = await deps.compile(HELPER_SOURCE, HELPER_PLIST, HELPER_BIN);
    if (r.ok) {
      helperError = null;
      hostLog(SCOPE, "info", `ears helper compiled in ${r.ms}ms → ${HELPER_BIN}`);
    } else {
      helperError = r.error ?? "compile failed";
      hostLog(SCOPE, "error", "ears helper compile failed", { error: helperError });
    }
    return r.ok;
  })().finally(() => {
    compiling = false;
    compileInflight = null;
  });
  return compileInflight;
}

// ---------------------------------------------------------------------------
// start / stop
// ---------------------------------------------------------------------------

export async function startEars(): Promise<boolean> {
  if (rt && !rt.stopping) return true;
  if (!isMac()) {
    lastError = `ambient listening is macOS-only (platform ${platform()})`;
    setState({ state: "off" });
    return false;
  }
  setState({ state: "starting" });
  const ok = await ensureHelperCompiled();
  if (!ok) {
    lastError = helperError ?? "helper unavailable";
    setState({ state: "error" });
    return false;
  }
  const settings = readPresenceSettings();
  const r: Runtime = {
    child: null,
    segmenter: newSegmenter(settings.wakeWord),
    onset: new OnsetDetector({ sustainMs: 150 }),
    barge: null,
    speaking: false,
    muted: false,
    tick: null,
    unsubscribeSpeaking: null,
    restarts: 0,
    stopping: false,
    startedAt: deps.now(),
    levelListeners: new Set(),
    transcriptListeners: new Set(),
  };
  rt = r;
  r.unsubscribeSpeaking = deps.subscribeSpeaking((speaking) => onSpeaking(r, speaking));
  r.tick = setInterval(() => onTick(r), TICK_MS);
  (r.tick as unknown as { unref?: () => void }).unref?.();
  spawn(r);
  void deps.warmAcks();
  return true;
}

export async function stopEars(reason = "stop"): Promise<void> {
  const r = rt;
  if (!r) return;
  r.stopping = true;
  rt = null;
  if (r.tick) clearInterval(r.tick);
  r.unsubscribeSpeaking?.();
  const child = r.child;
  r.child = null;
  if (child) {
    try {
      child.write(helperCommand("quit"));
    } catch {
      /* ignore */
    }
    const t = setTimeout(() => child.kill(), 1500);
    await Promise.race([child.exited.catch(() => 0), new Promise((res) => setTimeout(res, 1800))]);
    clearTimeout(t);
  }
  level = null;
  setState({ state: "off", heard: null }, { force: true });
  hostLog(SCOPE, "info", `ears stopped (${reason})`);
}

function spawn(r: Runtime) {
  if (r.stopping || rt !== r) return;
  let child: HelperChild;
  try {
    child = deps.spawnHelper(HELPER_BIN, ["--level-ms", String(LEVEL_MS)]);
  } catch (e) {
    lastError = `could not start the ears helper: ${(e as Error).message}`;
    hostLog(SCOPE, "error", lastError);
    setState({ state: "error" });
    scheduleRestart(r);
    return;
  }
  r.child = child;
  hostLog(SCOPE, "info", `ears helper started${child.pid ? ` (pid ${child.pid})` : ""}`);
  const pumped = pump(r, child);
  void child.exited.then(async (code) => {
    // Drain stdout first: a helper that is denied permission prints its status and exits
    // in the same instant, and the decision below must see that status.
    await Promise.race([pumped.catch(() => {}), new Promise((res) => setTimeout(res, 1500))]);
    if (r.child !== child) return; // replaced or stopped on purpose
    r.child = null;
    if (r.stopping || rt !== r) return;
    const permissionProblem = permissions.microphone === "denied" || permissions.speech === "denied" || permissions.microphone === "restricted" || permissions.speech === "restricted";
    if (permissionProblem) {
      lastError = lastError ?? "microphone / speech permission denied";
      setState({ state: "error" });
      hostLog(SCOPE, "warn", "ears helper exited: permission denied; not retrying until settings change");
      void stopEars("permission");
      return;
    }
    hostLog(SCOPE, "warn", `ears helper exited (${code}); restarting`);
    scheduleRestart(r);
  });
}

function scheduleRestart(r: Runtime) {
  if (r.stopping || rt !== r) return;
  const delay = RESTART_BACKOFF_MS[Math.min(r.restarts, RESTART_BACKOFF_MS.length - 1)]!;
  r.restarts++;
  if (r.restarts > 8) {
    lastError = lastError ?? "the ears helper keeps crashing";
    setState({ state: "error" });
    void stopEars("crash-loop");
    return;
  }
  setState({ state: "starting" });
  const t = setTimeout(() => spawn(r), delay);
  (t as unknown as { unref?: () => void }).unref?.();
}

async function pump(r: Runtime, child: HelperChild) {
  const splitter = new LineSplitter();
  try {
    for await (const chunk of child.stdout) {
      for (const line of splitter.push(chunk)) onLine(r, child, line);
    }
    for (const line of splitter.flush()) onLine(r, child, line);
  } catch (e) {
    if (!r.stopping) hostLog(SCOPE, "debug", "helper stdout ended", { error: e });
  }
  if (child.stderr) {
    try {
      let err = "";
      for await (const c of child.stderr) {
        err += Buffer.from(c).toString("utf8");
        if (err.length > 2000) break;
      }
      const t = err.trim();
      if (t && !r.stopping) hostLog(SCOPE, "debug", "helper stderr", { stderr: t.slice(0, 500) });
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// events
// ---------------------------------------------------------------------------

/** Feed one helper stdout line (exported for tests). */
export function onLine(r: Runtime, child: HelperChild, line: string) {
  const ev = parseHelperLine(line);
  if (!ev) return;
  onHelperEvent(r, child, ev);
}

function onHelperEvent(r: Runtime, child: HelperChild, ev: HelperEvent) {
  const now = deps.now();
  switch (ev.type) {
    case "status":
      permissions = { microphone: ev.mic, speech: ev.speech, onDevice: ev.onDevice };
      return;
    case "ready":
      r.restarts = 0;
      lastError = null;
      if (r.speaking) child.write(helperCommand("pause"));
      setState({ state: r.speaking ? "speaking" : "listening" });
      return;
    case "session":
      if (ev.event === "restart") r.segmenter.reset();
      return;
    case "level": {
      level = ev.rms;
      for (const l of r.levelListeners) l(ev.rms, now);
      if (r.speaking && r.barge) {
        if (r.barge.push(ev.rms, now)) onBargeIn(r, child, now);
      } else {
        r.onset.push(ev.rms, now);
      }
      return;
    }
    case "partial":
    case "final": {
      if (r.muted) return; // JARVIS is talking; the recogniser is paused anyway
      for (const l of r.transcriptListeners) l(ev.text);
      const events = r.segmenter.push({ kind: ev.type, text: ev.text, at: now });
      for (const e of events) void onSegment(r, child, e);
      return;
    }
    case "error":
      lastError = ev.message;
      hostLog(SCOPE, ev.code === "permission" ? "warn" : "error", `ears helper: ${ev.message}`);
      if (ev.code === "permission") setState({ state: "error" });
      return;
    case "paused":
    case "resumed":
    case "hello":
    case "bye":
      return;
  }
}

function onSpeaking(r: Runtime, speaking: boolean) {
  if (rt !== r) return;
  r.speaking = speaking;
  const now = deps.now();
  if (speaking) {
    r.muted = true;
    r.barge = new BargeInGate(now);
    r.child?.write(helperCommand("pause"));
    if (state.state !== "capturing") setState({ state: "speaking" });
  } else {
    r.muted = false;
    r.barge = null;
    r.child?.write(helperCommand("resume"));
    if (!turnInFlight && !r.segmenter.isCapturing) setState({ state: "listening" });
  }
}

function onBargeIn(r: Runtime, child: HelperChild, now: number) {
  hostLog(SCOPE, "info", "barge-in: owner is talking over JARVIS");
  deps.stopSpeaking();
  r.muted = false;
  r.barge = null;
  child.write(helperCommand("resume"));
  const settings = readPresenceSettings();
  if (settings.bargeInCancels) void deps.cancelActiveTurn().catch(() => false);
  // What follows is the command — no second wake word needed.
  for (const e of r.segmenter.wake(now)) void onSegment(r, child, e);
}

function onTick(r: Runtime) {
  if (rt !== r || r.stopping) return;
  const now = deps.now();
  for (const e of r.segmenter.tick(now)) void onSegment(r, r.child ?? dummyChild, e);
}

const dummyChild: HelperChild = { stdout: (async function* () {})(), exited: Promise.resolve(0), write: () => {}, kill: () => {} };

async function onSegment(r: Runtime, child: HelperChild, e: SegmenterEvent) {
  const settings = readPresenceSettings();
  switch (e.type) {
    case "wake": {
      if (r.speaking) deps.stopSpeaking();
      setState({ state: "capturing", heard: e.inline || null }, { force: true });
      if (settings.chime) void deps.playChime("wake");
      return;
    }
    case "hearing":
      setState({ heard: e.text });
      return;
    case "timeout":
      setState({ state: r.speaking ? "speaking" : "listening", heard: null }, { force: true });
      return;
    case "stop": {
      hostLog(SCOPE, "info", "owner said stop");
      deps.stopSpeaking();
      const cancelled = await deps.cancelActiveTurn().catch(() => false);
      if (settings.chime) void deps.playChime("stop");
      setState({ state: "listening", heard: null, lastUtterance: cancelled ? "(cancelled)" : state.lastUtterance }, { force: true });
      return;
    }
    case "utterance": {
      const text = e.text.trim();
      if (!text) {
        setState({ state: "listening", heard: null }, { force: true });
        return;
      }
      await runUtterance(r, child, text);
      return;
    }
  }
}

async function runUtterance(r: Runtime, _child: HelperChild, text: string) {
  turnInFlight = true;
  setState({ state: "thinking", heard: null, lastUtterance: text }, { force: true });
  hostLog(SCOPE, "info", `heard: "${text.slice(0, 120)}"`);
  let reply = "";
  try {
    reply = await deps.handleInbound(text);
  } catch (e) {
    reply = "Sorry, something went wrong on my end.";
    hostLog(SCOPE, "error", "ears turn failed", { error: e });
  } finally {
    turnInFlight = false;
  }
  if (rt !== r) return;
  if (reply.trim()) {
    try {
      await deps.speak(reply);
    } catch (e) {
      if (!/aborted|stopped/i.test((e as Error)?.message ?? "")) hostLog(SCOPE, "warn", "could not speak the reply", { error: e });
    }
  }
  if (rt === r && !r.speaking && !r.segmenter.isCapturing) setState({ state: "listening" }, { force: true });
}

// ---------------------------------------------------------------------------
// status / boot / test
// ---------------------------------------------------------------------------

export function presenceInstructions(settings = readPresenceSettings()): string[] {
  const out: string[] = [];
  if (!isMac()) {
    out.push(`Ambient listening runs on the Mac only (this daemon reports platform "${platform()}"). Use the PWA's "Listen for 'Jarvis'" toggle on the phone instead.`);
    return out;
  }
  const h = helperStatus();
  if (!h.swiftc) out.push("Install the Xcode Command Line Tools so the listening helper can be compiled: run `xcode-select --install` in Terminal, then turn listening on again.");
  else if (h.error) out.push(`The listening helper failed to compile: ${h.error}`);
  else if (!h.compiled) out.push("The listening helper compiles automatically (about 5 s) the first time listening is turned on.");
  const mic = permissions.microphone;
  const sp = permissions.speech;
  if (mic === "denied" || mic === "restricted") out.push("Microphone access is denied. System Settings → Privacy & Security → Microphone → enable the app that runs JARVIS (Terminal, JARVIS.app or jarvis-ears), then turn listening off and on.");
  if (sp === "denied" || sp === "restricted") out.push("Speech Recognition is denied. System Settings → Privacy & Security → Speech Recognition → enable the app that runs JARVIS, then turn listening off and on.");
  if ((mic === "undetermined" || sp === "undetermined") && settings.enabled) out.push("macOS will ask for Microphone and Speech Recognition access when listening starts — click Allow on both prompts.");
  if (!settings.enabled) out.push(`Turn on "Listen on this Mac" to let JARVIS hear "${settings.wakeWord}".`);
  if (permissions.onDevice === false) out.push("On-device recognition is not available for this language on this Mac; Apple's servers will transcribe (download the English dictation pack in System Settings → Keyboard → Dictation for offline use).");
  return out;
}

export function getPresenceStatus(): PresenceStatus {
  const settings = readPresenceSettings();
  return {
    settings,
    platform: platform(),
    supported: isMac(),
    running: isEarsRunning(),
    state,
    helper: helperStatus(),
    permissions,
    instructions: presenceInstructions(settings),
    error: lastError,
    level,
  };
}

export async function startPresence(): Promise<void> {
  booted = true;
  const s = readPresenceSettings();
  if (!s.enabled) {
    hostLog(SCOPE, "info", `presence: off (wake word "${s.wakeWord}")`);
    return;
  }
  if (!isMac()) {
    hostLog(SCOPE, "info", `presence: enabled but unsupported on ${platform()}`);
    return;
  }
  // Never block boot on swiftc or the mic.
  void startEars().then((ok) => {
    if (!ok) hostLog(SCOPE, "warn", `presence: ears did not start: ${lastError ?? "unknown"}`);
  });
}

export async function stopPresence(): Promise<void> {
  booted = false;
  await stopEars("shutdown");
}

/**
 * POST /api/presence/test: speak "Listening, sir." (so the owner hears the Mac),
 * then sample the microphone for ~3 s — through the running ears, or a one-off
 * helper run when listening is off — and report levels + whether speech was heard.
 */
export async function runPresenceTest(): Promise<PresenceTestResult> {
  const levels: number[] = [];
  let transcript: string | null = null;
  let spoke = false;
  const onset = new OnsetDetector({ sustainMs: 150 });
  let heardSpeech = false;
  const settings = readPresenceSettings();

  if (!isMac()) {
    return { ok: false, spoke: false, levels, peak: 0, heardSpeech: false, transcript: null, permissions: { microphone: permissions.microphone, speech: permissions.speech }, detail: presenceInstructions(settings).join(" ") || "unsupported platform" };
  }
  try {
    await deps.speak(TEST_LINE);
    spoke = true;
  } catch (e) {
    hostLog(SCOPE, "warn", "test: could not speak", { error: e });
  }

  const onLevel = (rms: number, at: number) => {
    levels.push(Number(rms.toFixed(5))); // a quiet room sits around 1e-4; 4 decimals would read as a dead mic
    if (onset.push(rms, at)) heardSpeech = true;
  };

  if (rt && !rt.stopping) {
    const r = rt;
    const onText = (t: string) => {
      transcript = t;
    };
    r.levelListeners.add(onLevel);
    r.transcriptListeners.add(onText);
    await new Promise((res) => setTimeout(res, TEST_WINDOW_MS));
    r.levelListeners.delete(onLevel);
    r.transcriptListeners.delete(onText);
  } else {
    const ok = await ensureHelperCompiled();
    if (!ok) {
      return { ok: false, spoke, levels, peak: 0, heardSpeech: false, transcript: null, permissions: { microphone: permissions.microphone, speech: permissions.speech }, detail: helperError ?? "helper unavailable" };
    }
    const child = deps.spawnHelper(HELPER_BIN, ["--seconds", String(TEST_WINDOW_MS / 1000), "--level-ms", String(LEVEL_MS)]);
    const splitter = new LineSplitter();
    const deadline = setTimeout(() => child.kill(), TEST_WINDOW_MS + 8000);
    try {
      for await (const chunk of child.stdout) {
        for (const line of splitter.push(chunk)) {
          const ev = parseHelperLine(line);
          if (!ev) continue;
          if (ev.type === "status") permissions = { microphone: ev.mic, speech: ev.speech, onDevice: ev.onDevice };
          else if (ev.type === "level") onLevel(ev.rms, deps.now());
          else if (ev.type === "partial" || ev.type === "final") transcript = ev.text;
          else if (ev.type === "error") lastError = ev.message;
        }
      }
    } finally {
      clearTimeout(deadline);
    }
    await child.exited.catch(() => 0);
  }
  const peak = levels.reduce((m, v) => (v > m ? v : m), 0);
  const permOk = permissions.microphone === "granted" && permissions.speech === "granted";
  const detail = !permOk
    ? presenceInstructions(settings).join(" ") || "permissions missing"
    : levels.length === 0
      ? "no microphone samples arrived — is an input device connected?"
      : heardSpeech
        ? `heard speech (peak ${peak.toFixed(3)})${transcript ? `: "${transcript}"` : ""}`
        : `microphone is live (peak ${peak.toFixed(3)}); say something during the window to see speech detected`;
  return { ok: permOk && levels.length > 0, spoke, levels, peak, heardSpeech, transcript, permissions: { microphone: permissions.microphone, speech: permissions.speech }, detail };
}

/** Test hook: reset module state. */
export function _resetPresenceForTests(): void {
  rt = null;
  booted = false;
  lastError = null;
  helperError = null;
  compiling = false;
  compileInflight = null;
  permissions = { microphone: "unknown", speech: "unknown", onDevice: null };
  level = null;
  state = { state: "off", heard: null, lastUtterance: null, at: Date.now() };
  turnInFlight = false;
}

/** Test hook: the live runtime (null when stopped). */
export function _runtimeForTests(): { segmenter: UtteranceSegmenter; speaking: boolean; muted: boolean; child: HelperChild | null } | null {
  return rt ? { segmenter: rt.segmenter, speaking: rt.speaking, muted: rt.muted, child: rt.child } : null;
}

export type { Runtime as EarsRuntime };
