"use client";
// Full-screen "JARVIS is calling" sheet (MK2-API "Calls", PWA backend).
//
// Lifecycle: WS global `call` {id,status:"ringing",message} (or ?call=<id> on
// load) → ring (Web Audio two-tone) → Answer → POST /answer → speak the opening
// line → loop { listen → POST /say → speak reply } until the daemon says hangup,
// the user hangs up, or the server reports a terminal status.
//
// Pure state lives in lib/calls.ts (reduceCall); this file owns side effects:
// audio, mic, wake lock, network.

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Phone, PhoneOff, Mic, MicOff, Volume2, Keyboard, AlertTriangle, Sparkles, X, Send } from "lucide-react";
import { api } from "@/lib/api";
import { useGlobalEvents } from "@/lib/ws";
import { speakAndWait, stopSpeaking, startListening, speechInputSupported, isFatalListenError, type ListenHandle } from "@/lib/voice";
import { createRingTone, type RingTone } from "@/lib/ringtone";
import {
  INITIAL_CALL_STATE,
  reduceCall,
  parseCallEvent,
  parseSayResponse,
  shouldHangup,
  isRingingStatus,
  isTerminalStatus,
  isCallActive,
  isSheetVisible,
  firstLine,
  formatElapsed,
  elapsedMs,
  phaseLabel,
  type CallAction,
  type CallEndReason,
  type CallUiState,
} from "@/lib/calls";
import { cn } from "@/components/ui";

const ENDED_DISMISS_MS = 6000;
const SILENT_NUDGE_AT = 2; // consecutive empty listens before "I didn't catch that"
const SILENT_END_AT = 5; // consecutive empty listens before hanging up

type WakeLockSentinelLike = { release: () => Promise<void>; addEventListener?: (t: "release", fn: () => void) => void };
type NavigatorWithWakeLock = Navigator & { wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> } };

export interface CallSheetProps {
  /** From `/jarvis/?call=<id>`: shown if GET /api/calls/:id is still ringing. */
  initialCallId?: string | null;
}

export function CallSheet({ initialCallId }: CallSheetProps) {
  const [state, dispatchRaw] = useReducer(reduceCall, INITIAL_CALL_STATE);
  // Synchronous mirror so async loops never read a stale render.
  const latest = useRef<CallUiState>(INITIAL_CALL_STATE);
  const dispatch = useCallback((a: CallAction) => {
    latest.current = reduceCall(latest.current, a);
    dispatchRaw(a);
  }, []);

  const [needsTap, setNeedsTap] = useState(false);
  const [interim, setInterim] = useState("");
  const [draft, setDraft] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [micSupported, setMicSupported] = useState(true);

  const ringRef = useRef<RingTone | null>(null);
  const listenRef = useRef<ListenHandle | null>(null);
  const wakeRef = useRef<WakeLockSentinelLike | null>(null);
  const runIdRef = useRef(0);
  const speakingRef = useRef(false);
  const pendingEndRef = useRef<CallAction | null>(null);
  const textModeRef = useRef(false);
  const textResolverRef = useRef<((t: string | null) => void) | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => setMicSupported(speechInputSupported()), []);

  const alive = useCallback((runId: number) => runId === runIdRef.current && isCallActive(latest.current), []);

  // ---- side-effect helpers -------------------------------------------------
  const stopRing = useCallback(() => {
    ringRef.current?.stop();
    ringRef.current = null;
  }, []);

  const releaseWakeLock = useCallback(() => {
    const w = wakeRef.current;
    wakeRef.current = null;
    w?.release().catch(() => {});
  }, []);

  const requestWakeLock = useCallback(async () => {
    try {
      const nav = navigator as NavigatorWithWakeLock;
      if (!nav.wakeLock || wakeRef.current) return;
      const s = await nav.wakeLock.request("screen");
      wakeRef.current = s;
      s.addEventListener?.("release", () => {
        if (wakeRef.current === s) wakeRef.current = null;
      });
    } catch {
      /* not allowed / unsupported */
    }
  }, []);

  /** Stop every side effect; safe to call repeatedly. */
  const teardown = useCallback(() => {
    runIdRef.current++;
    stopRing();
    stopSpeaking();
    speakingRef.current = false;
    pendingEndRef.current = null;
    listenRef.current?.abort();
    listenRef.current = null;
    const r = textResolverRef.current;
    textResolverRef.current = null;
    r?.(null);
    releaseWakeLock();
    setInterim("");
  }, [stopRing, releaseWakeLock]);

  const endCall = useCallback(
    (reason: CallEndReason, opts: { post?: boolean; error?: string } = {}) => {
      const id = latest.current.id;
      const wasLive = isCallActive(latest.current);
      teardown();
      dispatch({ type: "ended", reason, at: Date.now(), error: opts.error });
      if (opts.post && id && wasLive) api.hangupCall(id).catch(() => {});
    },
    [teardown, dispatch],
  );

  // Whatever path set phase=ended (local or server status), make sure effects stop.
  useEffect(() => {
    if (state.phase === "ended") teardown();
  }, [state.phase, teardown]);

  // Unmount: silence everything.
  useEffect(() => () => teardown(), [teardown]);

  // ---- incoming: WS -----------------------------------------------------------
  useGlobalEvents(["call"], (e) => {
    const ev = parseCallEvent(e.data);
    if (!ev) return;
    if (isRingingStatus(ev.status)) {
      dispatch({ type: "incoming", id: ev.id, message: ev.message ?? "", at: Date.now() });
      if (!ev.message) api.call(ev.id).then((c) => dispatch({ type: "message", id: ev.id, message: c.message ?? "" })).catch(() => {});
      return;
    }
    if (ev.id !== latest.current.id) return;
    if (isTerminalStatus(ev.status)) {
      const action: CallAction = { type: "server_status", id: ev.id, status: ev.status, at: Date.now(), error: ev.error };
      // Let JARVIS finish the sentence he is on (the daemon marks the call
      // completed as soon as /say returns hangup=true).
      if (speakingRef.current) pendingEndRef.current = action;
      else dispatch(action);
    }
  });

  // ---- incoming: deep link ------------------------------------------------
  useEffect(() => {
    if (!initialCallId) return;
    let cancelled = false;
    api
      .call(initialCallId)
      .then((c) => {
        if (cancelled || !isRingingStatus(c.status)) return;
        dispatch({ type: "incoming", id: c.id, message: c.message ?? "", at: Date.now() });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [initialCallId, dispatch]);

  // ---- ring tone while ringing -------------------------------------------------
  useEffect(() => {
    if (state.phase !== "ringing") return;
    const ring = createRingTone();
    ringRef.current = ring;
    ring.start().then((ok) => {
      if (ringRef.current === ring) setNeedsTap(!ok);
    });
    try {
      navigator.vibrate?.([400, 200, 400]);
    } catch {
      /* ignore */
    }
    return () => {
      if (ringRef.current === ring) ringRef.current = null;
      ring.stop();
      setNeedsTap(false);
    };
  }, [state.phase, state.id]);

  const retryRing = useCallback(() => {
    const r = ringRef.current;
    if (!r || !needsTap) return;
    r.start().then((ok) => {
      if (ok) setNeedsTap(false);
    });
  }, [needsTap]);

  // ---- elapsed clock + wake lock while live -------------------------------------
  const active = isCallActive(state);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    requestWakeLock();
    const onVis = () => {
      if (document.visibilityState === "visible") requestWakeLock();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [active, requestWakeLock]);

  // ---- auto-dismiss after the summary -------------------------------------------
  useEffect(() => {
    if (state.phase !== "ended") return;
    const t = setTimeout(() => dispatch({ type: "dismiss" }), state.error ? ENDED_DISMISS_MS * 2 : ENDED_DISMISS_MS);
    return () => clearTimeout(t);
  }, [state.phase, state.error, dispatch]);

  // Keep the transcript pinned to the latest line.
  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ block: "end" });
  }, [state.transcript.length, interim, state.phase]);

  // Focus the text field when it appears.
  useEffect(() => {
    if (state.phase === "listening" && state.textMode) inputRef.current?.focus();
  }, [state.phase, state.textMode]);

  // ---- conversation loop ----------------------------------------------------
  const sayLine = useCallback(
    async (runId: number, text: string): Promise<boolean> => {
      const t = text.trim();
      if (!t || !alive(runId)) return false;
      dispatch({ type: "speaking", text: t, at: Date.now() });
      speakingRef.current = true;
      let done = false;
      try {
        done = await speakAndWait(t);
      } finally {
        speakingRef.current = false;
        const pending = pendingEndRef.current;
        if (pending) {
          pendingEndRef.current = null;
          dispatch(pending);
        }
      }
      return done;
    },
    [alive, dispatch],
  );

  /** Resolve with one utterance ("" = nothing heard), or null when the call ended. */
  const listenOnce = useCallback(
    (runId: number): Promise<string | null> =>
      new Promise((resolve) => {
        if (!alive(runId)) return resolve(null);
        const waitForText = () => {
          if (!textModeRef.current) {
            textModeRef.current = true;
            dispatch({ type: "text_mode", on: true });
          }
          textResolverRef.current = resolve;
        };
        if (textModeRef.current || !speechInputSupported()) return waitForText();

        let finalText = "";
        let partial = "";
        const h = startListening({
          onResult: (t, final) => {
            partial = t;
            setInterim(t);
            if (final) finalText = t;
          },
          onEnd: (err) => {
            if (listenRef.current === h) listenRef.current = null;
            setInterim("");
            if (!alive(runId)) return resolve(null);
            if (err === "aborted") {
              // Switched to typing mid-listen → hand over to the text field.
              if (textModeRef.current) return waitForText();
              return resolve("");
            }
            if (isFatalListenError(err)) {
              dispatch({ type: "error", message: `Microphone unavailable (${err}). Type your replies instead.` });
              return waitForText();
            }
            resolve((finalText || partial || "").trim());
          },
        });
        if (!h) {
          dispatch({ type: "error", message: "Speech recognition is not available here. Type your replies instead." });
          return waitForText();
        }
        listenRef.current = h;
      }),
    [alive, dispatch],
  );

  const conversationLoop = useCallback(
    async (runId: number, id: string) => {
      let silent = 0;
      let failures = 0;
      while (alive(runId)) {
        dispatch({ type: "listening" });
        const heard = await listenOnce(runId);
        if (!alive(runId) || heard === null) return;
        if (!heard) {
          silent++;
          dispatch({ type: "silence" });
          if (silent === SILENT_NUDGE_AT) await sayLine(runId, "I didn't catch that, sir. Are you still there?");
          if (silent >= SILENT_END_AT) {
            await sayLine(runId, "I'll let you go, sir. Goodbye.");
            if (alive(runId)) endCall("completed", { post: true });
            return;
          }
          continue;
        }
        silent = 0;
        dispatch({ type: "heard", text: heard, at: Date.now() });
        let res: unknown;
        try {
          res = await api.sayToCall(id, heard);
          failures = 0;
        } catch (e) {
          failures++;
          const msg = (e as Error).message || "request failed";
          if (!alive(runId)) return;
          if (failures >= 2) {
            endCall("failed", { error: `Lost the line: ${msg}` });
            return;
          }
          dispatch({ type: "error", message: `Couldn't reach JARVIS (${msg}). Try again.` });
          continue;
        }
        if (!alive(runId)) return;
        const { text, hangup } = parseSayResponse(res);
        if (text) await sayLine(runId, text);
        if (!alive(runId)) return;
        if (hangup) {
          endCall("completed");
          return;
        }
      }
    },
    [alive, dispatch, listenOnce, sayLine, endCall],
  );

  const answer = useCallback(async () => {
    const id = latest.current.id;
    if (!id || latest.current.phase !== "ringing") return;
    const runId = ++runIdRef.current;
    stopRing();
    stopSpeaking();
    setNeedsTap(false);
    dispatch({ type: "answering", at: Date.now() });
    void requestWakeLock();

    let opening = latest.current.message;
    let oneWay = false;
    try {
      const r = await api.answerCall(id);
      if (typeof r?.message === "string" && r.message.trim()) opening = r.message.trim();
      oneWay = r?.hangup === true || shouldHangup(r);
    } catch (e) {
      if (runId !== runIdRef.current) return;
      endCall("failed", { error: `Couldn't answer: ${(e as Error).message}` });
      return;
    }
    if (runId !== runIdRef.current) return;
    dispatch({ type: "answered", at: Date.now(), message: opening });
    await sayLine(runId, opening);
    if (!alive(runId)) return;
    if (oneWay) {
      endCall("completed", { post: true });
      return;
    }
    await conversationLoop(runId, id);
  }, [stopRing, dispatch, requestWakeLock, endCall, sayLine, alive, conversationLoop]);

  const decline = useCallback(() => {
    const id = latest.current.id;
    if (!id) return;
    teardown();
    dispatch({ type: "ended", reason: "declined", at: Date.now() });
    api.declineCall(id).catch(() => {});
  }, [teardown, dispatch]);

  const hangup = useCallback(() => endCall("hangup", { post: true }), [endCall]);
  const dismiss = useCallback(() => {
    teardown();
    dispatch({ type: "dismiss" });
  }, [teardown, dispatch]);

  const toggleTextMode = useCallback(() => {
    const on = !textModeRef.current;
    textModeRef.current = on;
    dispatch({ type: "text_mode", on });
    if (on) {
      // Abort the open mic; listenOnce hands over to the text field.
      listenRef.current?.abort();
    } else {
      // Resolve a pending typed turn as silence so the loop re-opens the mic.
      const r = textResolverRef.current;
      textResolverRef.current = null;
      r?.("");
    }
  }, [dispatch]);

  const submitText = useCallback(() => {
    const t = draft.trim();
    const r = textResolverRef.current;
    if (!t || !r) return;
    textResolverRef.current = null;
    setDraft("");
    r(t);
  }, [draft]);

  // ---- render --------------------------------------------------------------
  const visible = isSheetVisible(state);
  const ringing = state.phase === "ringing";
  const ended = state.phase === "ended";
  const connected = active || ended;
  const elapsed = formatElapsed(elapsedMs(state, now));
  const preview = firstLine(state.message);

  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          key={state.id ?? "call"}
          role="dialog"
          aria-modal="true"
          aria-label={ringing ? "Incoming call from JARVIS" : "Call with JARVIS"}
          initial={{ opacity: 0, y: 48 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 48 }}
          transition={{ type: "spring", stiffness: 260, damping: 28 }}
          onPointerDown={ringing && needsTap ? retryRing : undefined}
          className="fixed inset-0 z-[100] flex flex-col overflow-hidden bg-[#070a12]/95 text-white backdrop-blur-xl"
          style={{
            paddingTop: "max(env(safe-area-inset-top), 16px)",
            paddingBottom: "max(env(safe-area-inset-bottom), 16px)",
            paddingLeft: "max(env(safe-area-inset-left), 16px)",
            paddingRight: "max(env(safe-area-inset-right), 16px)",
          }}
        >
          {/* ambient glow */}
          <div
            aria-hidden
            className={cn(
              "pointer-events-none absolute inset-0 -z-10 transition-colors duration-700",
              ringing && "bg-[radial-gradient(60%_40%_at_50%_20%,rgba(99,102,241,0.28),transparent)]",
              state.phase === "listening" && "bg-[radial-gradient(60%_40%_at_50%_20%,rgba(16,185,129,0.22),transparent)]",
              state.phase === "speaking" && "bg-[radial-gradient(60%_40%_at_50%_20%,rgba(129,140,248,0.3),transparent)]",
              (state.phase === "thinking" || state.phase === "connecting") && "bg-[radial-gradient(60%_40%_at_50%_20%,rgba(139,92,246,0.18),transparent)]",
              ended && "bg-[radial-gradient(60%_40%_at_50%_20%,rgba(113,113,122,0.18),transparent)]",
            )}
          />

          {/* top bar */}
          <div className="mx-auto flex w-full max-w-lg items-center justify-between px-1 pt-1 text-xs text-zinc-400">
            <span className="flex items-center gap-1.5">
              <span className={cn("h-1.5 w-1.5 rounded-full", ringing ? "bg-indigo-400 pulse-dot" : ended ? "bg-zinc-500" : "bg-emerald-400 pulse-dot")} />
              {ringing ? "Incoming call" : ended ? "Call ended" : "On a call"}
            </span>
            <span className="flex items-center gap-3">
              {connected && (
                <span className="mono tabular-nums text-zinc-200" aria-label="Elapsed time">
                  {elapsed}
                </span>
              )}
              {ended && (
                <button onClick={dismiss} aria-label="Close" className="grid h-9 w-9 place-items-center rounded-full bg-white/5 text-zinc-300 hover:bg-white/10">
                  <X size={16} />
                </button>
              )}
            </span>
          </div>

          {/* avatar + status */}
          <div className={cn("mx-auto flex w-full max-w-lg flex-col items-center text-center", connected ? "mt-3" : "mt-[12vh]")}>
            <Avatar phase={state.phase} compact={connected} />
            <h1 className={cn("font-semibold tracking-tight", connected ? "mt-3 text-lg" : "mt-6 text-2xl")} aria-live="polite">
              {phaseLabel(state)}
            </h1>
            {ringing && (
              <>
                {preview && <p className="mt-3 max-w-sm text-balance text-base text-zinc-300">{preview}</p>}
                {needsTap ? (
                  <p className="mt-4 text-sm text-indigo-300">Tap to answer</p>
                ) : (
                  <p className="mt-4 text-xs text-zinc-500">Pulse-to-phone, no carrier required</p>
                )}
              </>
            )}
            {active && (
              <p className="mt-1 flex items-center gap-2 text-xs text-zinc-400" aria-live="polite">
                <StatusChip on={state.phase === "speaking"} icon={<Volume2 size={12} />} label="Speaker" tone="indigo" />
                <StatusChip
                  on={state.phase === "listening" && !state.textMode}
                  icon={state.textMode || !micSupported ? <MicOff size={12} /> : <Mic size={12} />}
                  label={state.textMode ? "Typing" : micSupported ? "Mic" : "No mic"}
                  tone="emerald"
                />
              </p>
            )}
            {ended && state.transcript.length === 0 && preview && <p className="mt-3 max-w-sm text-sm text-zinc-400">{preview}</p>}
          </div>

          {/* transcript */}
          {connected && (
            <div className="mx-auto mt-4 flex w-full max-w-lg min-h-0 flex-1 flex-col overflow-y-auto rounded-2xl border border-white/5 bg-white/[0.03] p-3" aria-label="Call transcript" aria-live="polite">
              {state.transcript.length === 0 && state.phase === "connecting" && <p className="text-center text-xs text-zinc-500">Connecting…</p>}
              <div className="flex flex-col gap-2">
                {state.transcript.map((t, i) => (
                  <motion.div key={`${t.at}-${i}`} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className={cn("flex", t.role === "user" ? "justify-end" : "justify-start")}>
                    <div className={cn("max-w-[85%] whitespace-pre-wrap rounded-2xl px-3.5 py-2 text-sm leading-snug", t.role === "user" ? "rounded-br-sm bg-emerald-500/20 text-emerald-50" : "rounded-bl-sm bg-indigo-500/20 text-indigo-50")}>
                      {t.text}
                    </div>
                  </motion.div>
                ))}
                {interim && state.phase === "listening" && (
                  <div className="flex justify-end">
                    <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-emerald-500/10 px-3.5 py-2 text-sm italic text-emerald-200/70">{interim}</div>
                  </div>
                )}
                {state.phase === "thinking" && (
                  <div className="flex justify-start">
                    <div className="rounded-2xl rounded-bl-sm bg-indigo-500/10 px-3.5 py-2 text-sm text-indigo-200/70">
                      <Dots />
                    </div>
                  </div>
                )}
                {active && state.silentRounds > 0 && state.phase === "listening" && !state.textMode && (
                  <p className="text-center text-[11px] text-zinc-500">Nothing heard — speak, or switch to typing below.</p>
                )}
              </div>
              <div ref={transcriptEndRef} />
            </div>
          )}

          {/* error */}
          {state.error && (
            <div className="mx-auto mt-3 flex w-full max-w-lg items-start gap-2 rounded-xl border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-xs text-amber-100" role="alert">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1">{state.error}</span>
            </div>
          )}

          {/* typed fallback */}
          {active && state.textMode && (
            <form
              className="mx-auto mt-3 flex w-full max-w-lg items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                submitText();
              }}
            >
              <input
                ref={inputRef}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={state.phase === "listening" ? "Type your reply…" : "JARVIS is talking…"}
                disabled={state.phase !== "listening"}
                autoComplete="off"
                enterKeyHint="send"
                className="h-12 min-w-0 flex-1 rounded-xl border border-white/10 bg-white/5 px-4 text-base text-white placeholder:text-zinc-500 outline-none focus:border-indigo-400/50 disabled:opacity-50"
                aria-label="Your reply"
              />
              <button type="submit" disabled={!draft.trim() || state.phase !== "listening"} aria-label="Send" className="grid h-12 w-12 shrink-0 place-items-center rounded-xl bg-indigo-500 text-white disabled:opacity-40">
                <Send size={18} />
              </button>
            </form>
          )}

          {/* controls */}
          <div className="mx-auto mt-auto w-full max-w-lg pt-5">
            {ringing && (
              <div className="flex items-end justify-around px-4">
                <RoundButton onClick={decline} label="Decline" tone="red" icon={<PhoneOff size={28} />} />
                <RoundButton onClick={answer} label="Answer" tone="green" icon={<Phone size={28} />} pulse />
              </div>
            )}
            {active && (
              <div className="flex items-end justify-around px-4">
                <RoundButton
                  onClick={toggleTextMode}
                  label={state.textMode ? (micSupported ? "Use mic" : "Typing") : "Type instead"}
                  tone="grey"
                  small
                  disabled={state.textMode && !micSupported}
                  icon={state.textMode ? <Mic size={22} /> : <Keyboard size={22} />}
                />
                <RoundButton onClick={hangup} label="Hang up" tone="red" icon={<PhoneOff size={28} />} />
                <div className="w-16" aria-hidden />
              </div>
            )}
            {ended && (
              <div className="flex items-end justify-center px-4">
                <RoundButton onClick={dismiss} label="Close" tone="grey" icon={<X size={26} />} />
              </div>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// ---------------------------------------------------------------------------

function Avatar({ phase, compact }: { phase: CallUiState["phase"]; compact: boolean }) {
  const size = compact ? "h-16 w-16" : "h-28 w-28";
  const ringing = phase === "ringing";
  const speaking = phase === "speaking";
  const listening = phase === "listening";
  const busy = phase === "thinking" || phase === "connecting";
  const ringColor = listening ? "bg-emerald-400/40" : speaking ? "bg-indigo-300/50" : "bg-indigo-400/40";
  const animateRings = ringing || speaking || listening;
  const period = ringing ? 1.8 : speaking ? 1.1 : 2.2;
  return (
    <div className={cn("relative grid place-items-center", size)}>
      {animateRings &&
        [0, 1].map((i) => (
          <motion.span
            key={i}
            aria-hidden
            className={cn("absolute inset-0 rounded-full", ringColor)}
            initial={{ scale: 1, opacity: 0.55 }}
            animate={{ scale: ringing ? 1.9 : 1.5, opacity: 0 }}
            transition={{ duration: period, repeat: Infinity, ease: "easeOut", delay: (i * period) / 2 }}
          />
        ))}
      {busy && <motion.span aria-hidden className="absolute -inset-1 rounded-full border-2 border-dashed border-violet-300/40" animate={{ rotate: 360 }} transition={{ duration: 6, repeat: Infinity, ease: "linear" }} />}
      <motion.div
        animate={ringing ? { rotate: [0, -6, 6, -6, 6, 0] } : { rotate: 0 }}
        transition={ringing ? { duration: 0.7, repeat: Infinity, repeatDelay: 1.1 } : undefined}
        className={cn(
          "relative grid place-items-center rounded-full bg-gradient-to-br from-indigo-400 to-violet-600 text-white shadow-2xl shadow-indigo-500/30",
          size,
          speaking && "ring-4 ring-indigo-300/50",
          listening && "ring-4 ring-emerald-300/50",
        )}
      >
        <Sparkles size={compact ? 28 : 48} />
      </motion.div>
    </div>
  );
}

function StatusChip({ on, icon, label, tone }: { on: boolean; icon: React.ReactNode; label: string; tone: "indigo" | "emerald" }) {
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-full border px-2 py-0.5", on ? (tone === "indigo" ? "border-indigo-400/40 bg-indigo-500/15 text-indigo-100" : "border-emerald-400/40 bg-emerald-500/15 text-emerald-100") : "border-white/10 text-zinc-500")}>
      {icon} {label}
    </span>
  );
}

function Dots() {
  return (
    <span className="inline-flex gap-1" aria-label="JARVIS is thinking">
      {[0, 1, 2].map((i) => (
        <motion.span key={i} className="h-1.5 w-1.5 rounded-full bg-current" animate={{ opacity: [0.2, 1, 0.2] }} transition={{ duration: 1.1, repeat: Infinity, delay: i * 0.18 }} />
      ))}
    </span>
  );
}

function RoundButton({
  onClick,
  label,
  icon,
  tone,
  pulse,
  small,
  disabled,
}: {
  onClick: () => void;
  label: string;
  icon: React.ReactNode;
  tone: "red" | "green" | "grey";
  pulse?: boolean;
  small?: boolean;
  disabled?: boolean;
}) {
  const tones = {
    red: "bg-red-500 hover:bg-red-400 text-white shadow-red-500/30",
    green: "bg-emerald-500 hover:bg-emerald-400 text-white shadow-emerald-500/30",
    grey: "bg-white/10 hover:bg-white/15 text-zinc-100 shadow-black/20",
  };
  return (
    <div className="flex w-20 flex-col items-center gap-2">
      <div className="relative">
        {pulse && !disabled && <motion.span aria-hidden className="absolute inset-0 rounded-full bg-emerald-400/40" animate={{ scale: [1, 1.45], opacity: [0.6, 0] }} transition={{ duration: 1.4, repeat: Infinity, ease: "easeOut" }} />}
        <motion.button
          type="button"
          onClick={onClick}
          disabled={disabled}
          aria-label={label}
          whileTap={{ scale: 0.92 }}
          className={cn("relative grid place-items-center rounded-full shadow-xl transition disabled:opacity-40", small ? "h-14 w-14" : "h-[72px] w-[72px]", tones[tone])}
        >
          {icon}
        </motion.button>
      </div>
      <span className="text-xs text-zinc-300">{label}</span>
    </div>
  );
}
