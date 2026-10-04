"use client";

// Phone ears: "Listen for 'Jarvis'" in the PWA while the JARVIS page is open.
//
// Web Speech continuous recognition (restarted whenever the browser ends it) →
// the same UtteranceSegmenter the Mac helper uses (@jarvis/shared) → wake word →
// optional chime → capture until ~1.2 s silence / 12 s → onUtterance(text). The
// page plays the instant ack first and sends the text as a normal message.
// Recognition is paused while JARVIS speaks (the phone would hear itself); the
// energy barge-in monitor in lib/voice.ts covers talking over it.
//
// Also here: the small /api/presence client (status / settings / test) used by the
// JARVIS page and the Presence settings card.

import { UtteranceSegmenter, type PresenceSettingsUpdate, type PresenceStatus, type PresenceTestResult, type SegmenterEvent } from "@jarvis/shared";
import { DAEMON_BASE } from "@/lib/api";
import { createRecognizer, isFatalListenError, speechInputSupported, subscribeSpeaking, isSpeaking, type Recognizer } from "@/lib/voice";

export type EarsUiState = "off" | "listening" | "capturing" | "paused" | "error";

export interface EarsOptions {
  wakeWord?: string;
  /** Play a short beep when the wake word is heard (default true). */
  chime?: boolean;
  lang?: string;
  onState: (state: EarsUiState, detail?: string) => void;
  /** A complete utterance after the wake word. The handle pauses until the promise settles. */
  onUtterance: (text: string) => void | Promise<void>;
  /** Live words after the wake word (for a "hearing…" line). */
  onHeard?: (text: string) => void;
  /** "stop" / "never mind" while JARVIS works or talks. */
  onStop?: () => void;
}

export interface EarsHandle {
  stop(): void;
  /** Temporarily release the recogniser (e.g. while the push-to-talk mic is used). */
  pause(): void;
  resume(): void;
  readonly state: EarsUiState;
}

/** What iOS Safari users need to know (rendered in the UI next to the toggle). */
export const EARS_IOS_CAVEATS: readonly string[] = [
  "Works only while this page is open and the screen is on — iOS stops recognition when the app goes to the background or the phone locks.",
  "Safari ends recognition after each pause and plays its own start tone on every restart; JARVIS restarts it automatically.",
  "Needs HTTPS (or the daemon's Tailscale address) and microphone permission for the site — allow it when asked.",
  "Speech is transcribed by Apple's servers in Safari; use the Mac's \"Listen on this Mac\" for on-device recognition.",
];

export function earsSupported(): boolean {
  return speechInputSupported();
}

export function isIosSafari(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return /iP(hone|ad|od)/.test(ua) || (/Macintosh/.test(ua) && typeof document !== "undefined" && "ontouchend" in document);
}

/** Short in-browser beep (no asset): two quick notes, ~120 ms. Never throws. */
export function playBeep(opts: { single?: boolean } = {}): void {
  if (typeof window === "undefined") return;
  try {
    const Ctx = (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext) as typeof AudioContext;
    const ctx = new Ctx();
    const t0 = ctx.currentTime;
    const notes = opts.single ? [[660, 0, 0.09]] : [[880, 0, 0.06], [1320, 0.06, 0.06]];
    for (const [f, start, len] of notes) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = f;
      g.gain.setValueAtTime(0, t0 + start);
      g.gain.linearRampToValueAtTime(0.25, t0 + start + 0.006);
      g.gain.setValueAtTime(0.25, t0 + start + len - 0.006);
      g.gain.linearRampToValueAtTime(0, t0 + start + len);
      osc.connect(g).connect(ctx.destination);
      osc.start(t0 + start);
      osc.stop(t0 + start + len + 0.01);
    }
    setTimeout(() => void ctx.close().catch(() => {}), 400);
  } catch {
    /* no audio */
  }
}

const TICK_MS = 150;
const RESTART_BACKOFF_MS = [250, 500, 1000, 2000, 5000];

/**
 * Start ambient listening in the browser. Returns null when speech input is
 * unsupported. The handle must be stopped when the page unmounts.
 */
export function startEars(opts: EarsOptions): EarsHandle | null {
  if (!earsSupported()) return null;
  const segmenter = new UtteranceSegmenter({ wakeWord: opts.wakeWord, silenceMs: 1200, maxMs: 12_000, idleAfterWakeMs: 6000 });
  let rec: Recognizer | null = null;
  let state: EarsUiState = "off";
  let stopped = false;
  let paused = false; // explicit pause() or JARVIS speaking
  let pausedBySpeech = false;
  let busy = false; // an utterance is being handled
  let restarts = 0;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let sessionText = "";

  const setState = (s: EarsUiState, detail?: string) => {
    if (state === s && !detail) return;
    state = s;
    try {
      opts.onState(s, detail);
    } catch {
      /* ignore */
    }
  };

  const handle = (events: SegmenterEvent[]) => {
    for (const e of events) {
      switch (e.type) {
        case "wake":
          if (opts.chime !== false) playBeep();
          setState("capturing");
          if (e.inline) opts.onHeard?.(e.inline);
          break;
        case "hearing":
          opts.onHeard?.(e.text);
          break;
        case "timeout":
          setState(paused ? "paused" : "listening");
          break;
        case "stop":
          if (opts.chime !== false) playBeep({ single: true });
          opts.onStop?.();
          setState(paused ? "paused" : "listening");
          break;
        case "utterance": {
          const text = e.text.trim();
          if (!text) {
            setState(paused ? "paused" : "listening");
            break;
          }
          busy = true;
          Promise.resolve()
            .then(() => opts.onUtterance(text))
            .catch(() => {})
            .finally(() => {
              busy = false;
              if (!stopped && !paused) setState("listening");
            });
          break;
        }
      }
    }
  };

  const tick = setInterval(() => {
    if (stopped) return;
    handle(segmenter.tick(Date.now()));
  }, TICK_MS);

  const stopRecognizer = () => {
    const r = rec;
    rec = null;
    if (!r) return;
    try {
      if (r.abort) r.abort();
      else r.stop();
    } catch {
      /* ignore */
    }
  };

  const scheduleRestart = (delay: number) => {
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      startRecognizer();
    }, delay);
  };

  const startRecognizer = () => {
    if (stopped || paused || rec) return;
    sessionText = "";
    segmenter.reset();
    let endedWithError: string | undefined;
    const r = createRecognizer(
      (text, final) => {
        if (stopped || paused || rec !== r) return;
        sessionText = text;
        handle(segmenter.push({ kind: final ? "final" : "partial", text, at: Date.now() }));
      },
      () => {
        if (rec !== r) return;
        rec = null;
        if (stopped || paused) return;
        if (isFatalListenError(endedWithError)) {
          setState("error", endedWithError === "not-allowed" ? "Microphone access was denied for this site." : `Speech recognition unavailable (${endedWithError}).`);
          return;
        }
        // Browsers end continuous sessions after silence / ~60 s; restart with a small backoff.
        const delay = RESTART_BACKOFF_MS[Math.min(restarts, RESTART_BACKOFF_MS.length - 1)]!;
        restarts = endedWithError ? restarts + 1 : 0;
        scheduleRestart(delay);
      },
      { lang: opts.lang ?? "en-GB", continuous: true },
    );
    if (!r) {
      setState("error", "Speech recognition is not available in this browser.");
      return;
    }
    (r as unknown as { onerror: (e: { error?: string }) => void }).onerror = (e) => {
      endedWithError = e?.error ?? "error";
      // onend follows in every browser; make sure it does.
      setTimeout(() => {
        if (rec === r) {
          rec = null;
          if (!stopped && !paused) scheduleRestart(500);
        }
      }, 800);
    };
    rec = r;
    try {
      r.start();
      if (!busy) setState(segmenter.isCapturing ? "capturing" : "listening");
    } catch (e) {
      rec = null;
      setState("error", (e as Error)?.message || "could not start recognition");
    }
  };

  const doPause = (bySpeech: boolean) => {
    if (bySpeech) pausedBySpeech = true;
    if (paused) return;
    paused = true;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    stopRecognizer();
    if (!busy) setState("paused");
  };
  const doResume = (bySpeech: boolean) => {
    if (bySpeech) pausedBySpeech = false;
    else if (pausedBySpeech) return; // JARVIS is still talking; resume when it stops
    if (!paused || stopped) return;
    paused = false;
    // A fresh recogniser session: JARVIS's own words must not linger in the hypothesis.
    scheduleRestart(150);
  };

  // Do not hear JARVIS talking (the page's own speaker).
  const unsubSpeaking = subscribeSpeaking((on) => (on ? doPause(true) : doResume(true)));
  if (isSpeaking()) doPause(true);
  else startRecognizer();

  return {
    get state() {
      return state;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(tick);
      if (restartTimer) clearTimeout(restartTimer);
      unsubSpeaking();
      stopRecognizer();
      segmenter.cancel();
      void sessionText;
      setState("off");
    },
    pause: () => doPause(false),
    resume: () => doResume(false),
  };
}

// ---------------------------------------------------------------------------
// /api/presence client (the Mac ears)

async function http<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(DAEMON_BASE + path, { headers: { "content-type": "application/json" }, ...init });
  if (!r.ok) {
    let msg = r.statusText;
    try {
      const j = (await r.json()) as { error?: unknown };
      if (j?.error) msg = typeof j.error === "string" ? j.error : JSON.stringify(j.error);
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  return (await r.json()) as T;
}

export const presenceApi = {
  status: () => http<PresenceStatus>("/api/presence/status"),
  updateSettings: (patch: PresenceSettingsUpdate) => http<PresenceStatus>("/api/presence/settings", { method: "PUT", body: JSON.stringify(patch) }),
  /** Speaks "Listening, sir." on the Mac and samples its microphone for ~3 s. */
  test: () => http<PresenceTestResult>("/api/presence/test", { method: "POST" }),
};
