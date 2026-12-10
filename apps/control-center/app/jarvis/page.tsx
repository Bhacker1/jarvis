"use client";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowUp,
  AudioLines,
  Mic,
  Plus,
  Trash2,
  Square,
  ImagePlus,
  Camera,
  X,
  Check,
  AlertTriangle,
  MessageSquare,
  ChevronDown,
  Pencil,
  Settings as SettingsIcon,
  CircleHelp,
} from "lucide-react";
import {
  agentChannel,
  MAIN_CONVERSATION_ID,
  PULSE_CONVERSATION_ID,
  type AgentConversation,
  type AgentImageAttachment,
  type ProviderInfo,
  type JobEvent,
  type Approval,
} from "@jarvis/shared";
import { api, downscaleImage } from "@/lib/api";
import { useChannelEvents, useGlobalEvents, useSocketOpen, unwrapApproval } from "@/lib/ws";
import {
  speechInputSupported,
  speechOutputSupported,
  speak,
  stopSpeaking,
  warmVoice,
  useSpeaking,
  createRecognizer,
  playAck,
  startBargeInMonitor,
  type BargeInMonitor,
  type Recognizer,
} from "@/lib/voice";
import { EARS_IOS_CAVEATS, earsSupported, isIosSafari, presenceApi, startEars, type EarsHandle, type EarsUiState } from "@/lib/ears";
import { Button, Spinner, cn, Input } from "@/components/ui";
import { Orb, Popover, Toggle } from "@/components/primitives";
import { Markdown } from "@/components/Markdown";
import { ApprovalCard } from "@/components/ApprovalCard";
import { DebriefCard } from "@/components/DebriefCard";
import { CallSheet } from "@/components/CallSheet";
import { Pill, Expandable, JsonView, fmtMs, Notice } from "@/components/mk2";
import { timeAgo } from "@/lib/format";
import {
  EMPTY_TRANSCRIPT,
  reduceJobEvent,
  pendingApprovals,
  settleTranscript,
  repairSpacing,
  buildTranscript,
  addPendingUser,
  type TranscriptState,
  type TranscriptItem,
  type ToolChip,
} from "@/lib/transcript";
import { useStickToBottom } from "@/lib/stick-to-bottom";

const SPEAK_KEY = "jarvis.speak";

/** Incrementally fold the WS event list into transcript state. */
function useTranscript(events: JobEvent[]): TranscriptState {
  const ref = useRef<{ state: TranscriptState; count: number; last: JobEvent | null }>({
    state: EMPTY_TRANSCRIPT,
    count: 0,
    last: null,
  });
  return useMemo(() => {
    const r = ref.current;
    const contiguous = events.length >= r.count && (r.count === 0 || events[r.count - 1] === r.last);
    if (!contiguous) {
      r.state = buildTranscript(events);
    } else {
      let st = r.state;
      for (let i = r.count; i < events.length; i++) st = reduceJobEvent(st, events[i]);
      r.state = st;
    }
    r.count = events.length;
    r.last = events.length ? events[events.length - 1] : null;
    return r.state;
  }, [events]);
}

export default function JarvisPage() {
  const [conversations, setConversations] = useState<AgentConversation[]>([]);
  const [convError, setConvError] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string>(MAIN_CONVERSATION_ID);
  const [provider, setProvider] = useState<ProviderInfo | null>(null);
  const speaking = useSpeaking();
  const [serverBusy, setServerBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [images, setImages] = useState<(AgentImageAttachment & { preview: string })[]>([]);
  const [speakOn, setSpeakOn] = useState(false);
  const [listening, setListening] = useState(false);
  const [pending, setPending] = useState<{ text: string; at: number } | null>(null);
  /** A message typed while a turn was running: sent automatically when the turn ends. */
  const [queued, setQueued] = useState<{ text: string; voice?: boolean } | null>(null);
  /** `base.turns` at the moment the daemon said no turn was running (see the stale-busy check). */
  const [idleAtTurn, setIdleAtTurn] = useState<number | null>(null);
  const socketOpen = useSocketOpen();
  const [convMenu, setConvMenu] = useState(false);
  // Speech APIs only exist in the browser; gate on mount to keep the static
  // export's hydration consistent.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  // Tools that started before this page (or this conversation) was opened are history:
  // their chips render settled; only later ones animate in.
  useEffect(() => {
    chipsLiveSince = Date.now();
  }, [activeId]);
  const recognizerRef = useRef<Recognizer | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  // Camera (roadmap 5 — eyes): phones use the native capture input; desktops snapshot getUserMedia.
  const camInputRef = useRef<HTMLInputElement>(null);
  const camVideoRef = useRef<HTMLVideoElement>(null);
  const [camStream, setCamStream] = useState<MediaStream | null>(null);
  useEffect(() => {
    const v = camVideoRef.current;
    if (v && camStream) v.srcObject = camStream;
    return () => {
      if (camStream) camStream.getTracks().forEach((t) => t.stop());
    };
  }, [camStream]);

  async function attachPhoto(src: Blob | HTMLVideoElement) {
    try {
      const im = await downscaleImage(src, { maxPx: 1280, maxBytes: 400_000 });
      setImages((prev) => (prev.length >= 4 ? prev : [...prev, { mediaType: im.mediaType, dataBase64: im.dataBase64, preview: im.preview }]));
    } catch (e) {
      setSendError(e instanceof Error ? e.message : "Could not process the photo.");
    }
  }
  async function openCamera() {
    const phone = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;
    if (phone || !navigator.mediaDevices?.getUserMedia) {
      camInputRef.current?.click();
      return;
    }
    try {
      setCamStream(await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1280 } }, audio: false }));
    } catch {
      camInputRef.current?.click(); // no camera / denied → file picker
    }
  }
  async function snapCamera() {
    const v = camVideoRef.current;
    if (v && v.videoWidth) await attachPhoto(v);
    setCamStream(null);
  }
  const autoSentRef = useRef(false);
  const spokenRef = useRef<string | null>(null);
  /** True once a turn has run while this page was watching the current conversation. */
  const liveTurnRef = useRef(false);
  const lastSendRef = useRef(0);

  // Presence: instant ack, barge-in, phone ears ("Listen for 'Jarvis'").
  const [earsOn, setEarsOn] = useState(false);
  const [earsState, setEarsState] = useState<EarsUiState>("off");
  const [earsDetail, setEarsDetail] = useState<string | null>(null);
  const [earsHeard, setEarsHeard] = useState<string | null>(null);
  const [earsHelp, setEarsHelp] = useState(false);
  const earsRef = useRef<EarsHandle | null>(null);
  const bargeRef = useRef<BargeInMonitor | null>(null);
  /** Daemon-side presence settings (wake word, chime, whether barge-in also cancels the turn). */
  const presenceRef = useRef({ wakeWord: "jarvis", chime: true, bargeInCancels: false });
  /** The last text dictated with the mic button; sending it counts as voice-initiated. */
  const dictatedRef = useRef<string | null>(null);
  /** A voice-initiated turn speaks its reply even when the speaker toggle is off. */
  const speakNextRef = useRef(false);
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const busyRef = useRef(false);

  const channel = agentChannel(activeId);
  const events = useChannelEvents(channel, 0);
  const streamed = useTranscript(events);
  // The stream can miss `turn_end` (the socket dropped while the phone was locked). Once
  // the daemon confirms nothing is running, settle the transcript until a new turn starts.
  // Stored replies, as the message store reads them back (see repairSpacing).
  const [storedTexts, setStoredTexts] = useState<string[]>([]);
  const base = useMemo(
    () => repairSpacing(idleAtTurn !== null && idleAtTurn === streamed.turns ? settleTranscript(streamed) : streamed, storedTexts),
    [streamed, idleAtTurn, storedTexts],
  );
  const turnsRef = useRef(0);
  turnsRef.current = streamed.turns;

  // Optimistic user bubble until the daemon echoes it back as user_message.
  const transcript = useMemo(() => {
    if (!pending) return base;
    const echoed = base.items.some((it) => it.kind === "user" && !it.pending && it.text === pending.text && it.at >= pending.at - 60_000);
    return echoed ? base : addPendingUser(base, pending.text, pending.at);
  }, [base, pending]);
  const awaitingApproval = useMemo(() => pendingApprovals(transcript)[0] ?? null, [transcript]);

  // Follow the newest message while the reader is at the bottom, however the transcript
  // grows (history replay, streaming, late layout); never pull them back down once they
  // scroll up. `followLatest()` sticks again.
  const followLatest = useStickToBottom(listRef, transcript);

  const busy = transcript.busy || sending || serverBusy;
  busyRef.current = busy;

  // ---- data loading --------------------------------------------------------
  const loadConversations = useCallback(async () => {
    try {
      const list = await api.agentConversations();
      setConversations(list);
      setConvError(null);
      return list;
    } catch (e) {
      setConvError((e as Error).message);
      return [] as AgentConversation[];
    }
  }, []);

  useEffect(() => {
    loadConversations();
    api.agentProvider().then(setProvider).catch(() => setProvider(null));
    try {
      setSpeakOn(localStorage.getItem(SPEAK_KEY) === "1");
    } catch {
      /* ignore */
    }
    presenceApi
      .status()
      .then((s) => {
        presenceRef.current = { wakeWord: s.settings.wakeWord, chime: s.settings.chime, bargeInCancels: s.settings.bargeInCancels };
      })
      .catch(() => {});
  }, [loadConversations]);

  // Release the microphone when leaving the page.
  useEffect(
    () => () => {
      earsRef.current?.stop();
      earsRef.current = null;
      bargeRef.current?.stop();
      bargeRef.current = null;
    },
    [],
  );

  // Busy flag + reset per conversation (history itself arrives via WS replay).
  useEffect(() => {
    setPending(null);
    setSendError(null);
    setServerBusy(false);
    setQueued(null);
    setIdleAtTurn(null);
    liveTurnRef.current = false;
    spokenRef.current = null;
    followLatest();
    setStoredTexts([]);
    let alive = true;
    api
      .agentConversation(activeId, 80)
      .then((d) => {
        if (!alive) return;
        setServerBusy(!!d.busy);
        setStoredTexts(d.messages.flatMap((m) => (m.role === "assistant" && m.text ? [m.text] : [])));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [activeId, followLatest]);

  // Settle local flags when the stream says the turn is over.
  useEffect(() => {
    if (!base.busy && base.lastSeq > 0) {
      setSending(false);
      setServerBusy(false);
      if (pending && base.items.some((it) => it.kind === "user" && !it.pending && it.text === pending.text)) setPending(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base.busy, base.lastSeq]);

  // Refresh titles after a turn (first message names the conversation).
  const prevBusy = useRef(false);
  useEffect(() => {
    if (prevBusy.current && !base.busy) loadConversations();
    prevBusy.current = base.busy;
  }, [base.busy, loadConversations]);

  useEffect(() => {
    if (base.busy) liveTurnRef.current = true;
  }, [base.busy]);

  // The queued follow-up goes out as soon as the running turn is over.
  useEffect(() => {
    if (busy || !queued) return;
    const q = queued;
    setQueued(null);
    void sendRef.current?.(q.text, q.voice ? { voice: true } : {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, queued]);

  // Voice out. A voice-initiated turn (mic button, phone ears) is always answered aloud.
  useEffect(() => {
    const t = base.lastFinalText;
    if (!t || base.busy) return;
    // Only a reply that arrived while this page was watching is read out. Opening the
    // page or switching conversation replays history, and that is not news.
    if (!liveTurnRef.current && base.turns === 0) {
      spokenRef.current = t;
      return;
    }
    if (!speakOn && !speakNextRef.current) return;
    if (spokenRef.current === t) return;
    spokenRef.current = t;
    speakNextRef.current = false;
    speak(t).catch(() => {});
  }, [base.lastFinalText, base.busy, speakOn]);

  // Pending approvals raised by non-agent actors (Pulse, Protocols) never reach the
  // transcript (`approval_required` is only published for agent turns), but the Shell
  // badge links here for every pending approval — so list them above the transcript.
  const [otherApprovals, setOtherApprovals] = useState<Approval[]>([]);
  useEffect(() => {
    api
      .approvals()
      .then((r) => setOtherApprovals(r.pending))
      .catch(() => {});
  }, []);
  useGlobalEvents(["approval"], (e) => {
    const a = unwrapApproval(e.data);
    if (!a) {
      api.approvals().then((r) => setOtherApprovals(r.pending)).catch(() => {});
      return;
    }
    setOtherApprovals((prev) => {
      const rest = prev.filter((x) => x.id !== a.id);
      return a.status === "pending" ? [a, ...rest] : rest;
    });
  });
  const inTranscript = useMemo(() => new Set(transcript.items.filter((it) => it.kind === "approval").map((it) => it.id)), [transcript.items]);
  const standaloneApprovals = useMemo(() => otherApprovals.filter((a) => !inTranscript.has(a.id)), [otherApprovals, inTranscript]);

  // Provider changes from elsewhere (settings page) — keep the banner honest.
  useGlobalEvents(["connector_status", "notification"], () => {
    api.agentProvider().then(setProvider).catch(() => {});
  });

  // Quick-ask from the dashboard: /jarvis/?q=...  Incoming call deep link
  // (push notification tap): /jarvis/?call=<id> → CallSheet checks it is
  // still ringing.
  const [incomingCallId, setIncomingCallId] = useState<string | null>(null);
  useEffect(() => {
    if (autoSentRef.current) return;
    const params = new URLSearchParams(window.location.search);
    const q = params.get("q");
    const call = params.get("call");
    if (call) setIncomingCallId(call);
    if (q || call) history.replaceState(null, "", location.pathname);
    if (q) {
      autoSentRef.current = true;
      setInput(q);
      setTimeout(() => sendRef.current?.(q), 250);
    }
  }, []);

  // Stale-busy check: ask the daemon whether a turn is really running — when the socket
  // (re)connects, when the tab becomes visible again, and every 15 s while busy.
  useEffect(() => {
    if (!socketOpen) return;
    let alive = true;
    const check = () => {
      // A message sent moments ago may not have started its turn yet: that is not a stale flag.
      if (!busyRef.current || document.visibilityState !== "visible" || Date.now() - lastSendRef.current < 10_000) return;
      const id = activeIdRef.current;
      const turnsAtAsk = turnsRef.current;
      api
        .agentConversation(id, 1)
        .then((d) => {
          if (!alive || d.busy || id !== activeIdRef.current || turnsAtAsk !== turnsRef.current) return;
          setIdleAtTurn(turnsAtAsk);
          setServerBusy(false);
          setSending(false);
        })
        .catch(() => {});
    };
    // Let the reconnect replay land first, so a finished reply closes its own bubble.
    const first = setTimeout(check, 1500);
    const every = setInterval(check, 15_000);
    const onVisible = () => setTimeout(check, 1500);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearTimeout(first);
      clearInterval(every);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [socketOpen, activeId]);

  // ---- actions -------------------------------------------------------------
  const send = useCallback(
    async (override?: string, opts: { voice?: boolean } = {}) => {
      const text = (override ?? input).trim();
      if (!text && images.length === 0) return;
      if (busy) {
        // One follow-up can wait in line; it goes out the moment this turn ends.
        if (text && images.length === 0) {
          setQueued({ text, ...(opts.voice ? { voice: true } : {}) });
          if (override === undefined) setInput("");
          if (taRef.current) taRef.current.style.height = "";
        }
        return;
      }
      followLatest();
      lastSendRef.current = Date.now();
      setIdleAtTurn(null);
      const payloadText = text || "(image)";
      // Voice-initiated (mic button dictation or the phone ears): acknowledge instantly,
      // in parallel with the real turn, and speak the reply when it lands.
      const voice = opts.voice ?? (!!text && dictatedRef.current === text);
      dictatedRef.current = null;
      setInput("");
      setSendError(null);
      setSending(true);
      setPending({ text: payloadText, at: Date.now() });
      const imgs = images.map(({ mediaType, dataBase64 }) => ({ mediaType, dataBase64 }));
      setImages([]);
      if (taRef.current) taRef.current.style.height = "";
      if (voice && text) {
        speakNextRef.current = true;
        void playAck(text, { conversationId: activeId });
      }
      try {
        await api.sendAgentMessage(activeId, payloadText, imgs.length ? imgs : undefined);
      } catch (e) {
        setSending(false);
        setPending(null);
        setInput(text);
        setSendError((e as Error).message);
        speakNextRef.current = false;
        if (voice) stopSpeaking();
      }
    },
    [input, images, busy, activeId, followLatest],
  );
  const sendRef = useRef<((t?: string, opts?: { voice?: boolean }) => Promise<void>) | null>(null);
  sendRef.current = send;

  async function cancel() {
    stopSpeaking();
    try {
      await api.cancelAgentTurn(activeId);
    } catch (e) {
      setSendError((e as Error).message);
    }
  }

  async function newConversation() {
    stopSpeaking();
    try {
      const c = await api.createAgentConversation();
      await loadConversations();
      setActiveId(c.id);
      setConvMenu(false);
    } catch (e) {
      setConvError((e as Error).message);
    }
  }

  async function deleteConversation(id: string) {
    const isMain = id === MAIN_CONVERSATION_ID;
    if (!confirm(isMain ? "Clear the main conversation history?" : "Delete this conversation?")) return;
    stopSpeaking();
    try {
      await api.deleteAgentConversation(id);
      const list = await loadConversations();
      if (!isMain && id === activeId) setActiveId(list[0]?.id ?? MAIN_CONVERSATION_ID);
      if (isMain) {
        // Force a resubscribe so the cleared history is reflected.
        setActiveId(PULSE_CONVERSATION_ID);
        setTimeout(() => setActiveId(MAIN_CONVERSATION_ID), 0);
      }
    } catch (e) {
      setConvError((e as Error).message);
    }
  }

  async function renameConversation(id: string, title: string) {
    try {
      await api.renameAgentConversation(id, title);
      loadConversations();
    } catch (e) {
      setConvError((e as Error).message);
    }
  }

  function toggleSpeak() {
    stopSpeaking();
    setSpeakOn((v) => {
      try {
        localStorage.setItem(SPEAK_KEY, v ? "0" : "1");
      } catch {
        /* ignore */
      }
      if (!v) warmVoice();
      return !v;
    });
  }

  function toggleMic() {
    if (listening) {
      recognizerRef.current?.stop();
      return;
    }
    stopSpeaking();
    earsRef.current?.pause(); // one recogniser at a time
    const rec = createRecognizer(
      (t, final) => {
        setInput(t);
        if (final) {
          dictatedRef.current = t.trim();
          recognizerRef.current?.stop();
        }
      },
      () => {
        setListening(false);
        earsRef.current?.resume();
      },
    );
    if (!rec) return;
    recognizerRef.current = rec;
    setListening(true);
    rec.start();
  }

  /** Phone ears: "Listen for 'Jarvis'" while this page is open (Web Speech, restarted on end). */
  function toggleEars() {
    if (earsOn) {
      earsRef.current?.stop();
      earsRef.current = null;
      bargeRef.current?.stop();
      bargeRef.current = null;
      setEarsOn(false);
      setEarsState("off");
      setEarsHeard(null);
      return;
    }
    stopSpeaking();
    warmVoice();
    const p = presenceRef.current;
    const h = startEars({
      wakeWord: p.wakeWord,
      chime: p.chime,
      onState: (s, d) => {
        setEarsState(s);
        setEarsDetail(d ?? null);
        if (s !== "capturing") setEarsHeard(null);
      },
      onHeard: (t) => setEarsHeard(t),
      onUtterance: async (t) => {
        setEarsHeard(null);
        await sendRef.current?.(t, { voice: true });
      },
      onStop: () => {
        stopSpeaking();
        if (busyRef.current) api.cancelAgentTurn(activeIdRef.current).catch(() => {});
      },
    });
    if (!h) {
      setEarsDetail("Speech recognition is not available in this browser.");
      setEarsState("error");
      return;
    }
    earsRef.current = h;
    setEarsOn(true);
    if (isIosSafari()) setEarsHelp(true);
    // Barge-in: a sustained, clearly louder onset while JARVIS talks stops the speech
    // (and, when the Presence setting says so, cancels the running turn).
    startBargeInMonitor({
      onBarge: () => {
        if (presenceRef.current.bargeInCancels && busyRef.current) api.cancelAgentTurn(activeIdRef.current).catch(() => {});
      },
    }).then((m) => {
      if (earsRef.current === h) bargeRef.current = m;
      else m?.stop();
    });
  }

  function onPaste(e: React.ClipboardEvent) {
    const items = Array.from(e.clipboardData?.items ?? []);
    const files = items.filter((i) => i.kind === "file" && i.type.startsWith("image/"));
    if (!files.length) return;
    e.preventDefault();
    for (const it of files) {
      const f = it.getAsFile();
      if (f) addImageFile(f);
    }
  }

  function addImageFile(f: File) {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(f.type)) {
      setSendError("Only PNG, JPEG, GIF and WebP images are supported.");
      return;
    }
    if (f.size > 8 * 1024 * 1024) {
      setSendError("Image is too large (8 MB max).");
      return;
    }
    const r = new FileReader();
    r.onload = () => {
      const url = String(r.result);
      const dataBase64 = url.slice(url.indexOf(",") + 1);
      setImages((prev) => (prev.length >= 4 ? prev : [...prev, { mediaType: f.type, dataBase64, preview: url }]));
    };
    r.readAsDataURL(f);
  }

  const active = conversations.find((c) => c.id === activeId);
  const title = active?.title || (activeId === MAIN_CONVERSATION_ID ? "Main" : activeId === PULSE_CONVERSATION_ID ? "Pulse" : "New conversation");
  const providerNotReady = provider !== null && !provider.ready;
  const empty = transcript.items.length === 0 && !busy;

  return (
    <div className="mx-auto -mb-24 flex h-[calc(100dvh-8.75rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] max-w-3xl flex-col md:mb-0 md:h-[calc(100dvh-4rem)]">
      <CallSheet initialCallId={incomingCallId} />
      {camStream && (
        <div className="enter-fade fixed inset-0 z-50 grid place-items-center bg-black/60 p-4 backdrop-blur-[3px]" role="dialog" aria-label="Camera">
          <div className="glass-solid w-full max-w-lg rounded-3xl p-3">
            <video ref={camVideoRef} autoPlay playsInline muted className="aspect-video w-full rounded-2xl bg-black object-cover" />
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setCamStream(null)}>Cancel</Button>
              <Button onClick={() => void snapCamera()} title="Capture">
                <Camera size={16} strokeWidth={1.5} /> Capture
              </Button>
            </div>
          </div>
        </div>
      )}
      {/* Chat column */}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Header: which conversation this is, voice, new chat */}
        <div className="relative z-20 mb-3 flex items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            <button
              onClick={() => setConvMenu((v) => !v)}
              className="-ml-2 flex max-w-full items-center gap-1.5 rounded-xl px-2 py-1.5 text-left transition-state hover:bg-bg-1"
              aria-haspopup="listbox"
              aria-expanded={convMenu}
              title="Switch conversation"
            >
              <span className="truncate text-[17px] font-semibold tracking-tight text-fg">{title}</span>
              <ChevronDown size={16} strokeWidth={1.75} className={cn("shrink-0 text-fg-3 transition-state", convMenu && "rotate-180")} />
            </button>
            {(earsOn || (active?.channelOrigin && active.channelOrigin !== "web")) && (
              <p className="truncate text-[12px] text-fg-3" aria-live="polite">
                {active?.channelOrigin && active.channelOrigin !== "web" ? `From ${active.channelOrigin}` : ""}
                {earsOn && (
                  <span className={cn(earsState === "error" || earsState === "capturing" ? "text-fg" : "text-fg-2")}>
                    {active?.channelOrigin && active.channelOrigin !== "web" ? " · " : ""}
                    {earsState === "capturing"
                      ? earsHeard
                        ? `Hearing: “${earsHeard}”`
                        : "Listening…"
                      : earsState === "paused"
                        ? "Not listening while I speak"
                        : earsState === "error"
                          ? earsDetail ?? "Listening is unavailable"
                          : `Listening for “${presenceRef.current.wakeWord}”`}
                  </span>
                )}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {mounted && speechOutputSupported() && speaking && (
              <Button variant="danger" onClick={() => stopSpeaking()} title="Stop speaking" aria-label="Stop speaking">
                <Square size={14} strokeWidth={2} /> <span className="hidden sm:inline">Stop</span>
              </Button>
            )}
            {mounted && (earsSupported() || speechOutputSupported()) && (
              <Popover
                label="Voice"
                trigger={
                  <>
                    <AudioLines size={16} strokeWidth={1.75} className={cn(speaking && "animate-pulse")} />
                    <span className="hidden sm:inline">Voice</span>
                    {(earsOn || speakOn) && <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-signal shadow-[0_0_8px_var(--signal)]" />}
                  </>
                }
                triggerClassName="btn-ghost inline-flex h-9 items-center gap-2 rounded-[10px] px-3 text-[13px] font-medium transition-state"
                panelClassName="w-72"
              >
                <div className="flex flex-col gap-0.5">
                  {speechOutputSupported() && (
                    <div className="flex items-center justify-between gap-3 rounded-xl px-3 py-2.5">
                      <div className="min-w-0">
                        <div className="text-[13px] font-medium text-fg">Read replies aloud</div>
                        <div className="text-[12px] text-fg-3">JARVIS speaks every answer</div>
                      </div>
                      <Toggle checked={speakOn} onChange={() => toggleSpeak()} label="Read replies aloud" />
                    </div>
                  )}
                  {earsSupported() && (
                    <div className="flex items-center justify-between gap-3 rounded-xl px-3 py-2.5">
                      <div className="min-w-0">
                        <div className="text-[13px] font-medium text-fg">Listen for “{presenceRef.current.wakeWord}”</div>
                        <div className="text-[12px] text-fg-3">Hands-free while this page is open</div>
                      </div>
                      <Toggle checked={earsOn} onChange={() => toggleEars()} label={`Listen for ${presenceRef.current.wakeWord}`} />
                    </div>
                  )}
                </div>
              </Popover>
            )}
            <Button variant="ghost" onClick={newConversation} title="Start a new chat" aria-label="New chat">
              <Plus size={16} strokeWidth={1.75} />
              <span className="hidden sm:inline">New chat</span>
            </Button>
          </div>

          {convMenu && (
            <>
              <div aria-hidden className="fixed inset-0 z-10" onClick={() => setConvMenu(false)} />
              <div
                role="listbox"
                aria-label="Conversations"
                className="glass-solid enter-pop absolute left-0 top-full z-20 mt-1 flex max-h-[60dvh] w-[min(23rem,calc(100vw-2rem))] flex-col gap-0.5 overflow-y-auto rounded-2xl p-1.5"
              >
                {convError && <div className="px-3 py-2 text-[12px] text-danger">{convError}</div>}
                {conversations.length === 0 && !convError && <div className="px-3 py-2 text-[12px] text-fg-3">Only the main conversation so far.</div>}
                {conversations.map((c) => (
                  <ConversationRow
                    key={c.id}
                    c={c}
                    active={c.id === activeId}
                    onSelect={() => {
                      setActiveId(c.id);
                      setConvMenu(false);
                    }}
                    onDelete={() => deleteConversation(c.id)}
                    onRename={(t) => renameConversation(c.id, t)}
                  />
                ))}
              </div>
            </>
          )}
        </div>

        {/* Phone ears: how it behaves (iOS Safari especially) */}
        {earsOn && (earsHelp || earsState === "error") && (
          <div className="mb-3">
            <Notice tone={earsState === "error" ? "amber" : "indigo"}>
              <div className="flex items-start gap-2">
                <CircleHelp size={16} strokeWidth={1.5} className="mt-0.5 shrink-0" />
                <div className="min-w-0 flex-1 text-xs">
                  <div className="font-medium">
                    {earsState === "error" ? earsDetail ?? "Listening is unavailable." : `Say “${presenceRef.current.wakeWord}”, then your request. “Stop” or “never mind” cancels.`}
                  </div>
                  <ul className="mt-1 list-disc space-y-0.5 pl-4 opacity-90">
                    {EARS_IOS_CAVEATS.map((c) => (
                      <li key={c}>{c}</li>
                    ))}
                  </ul>
                  <div className="mt-1 opacity-80">For hands-free listening when this page is closed, turn on “Listen on this Mac” in Settings → Presence.</div>
                </div>
                <button onClick={() => setEarsHelp(false)} aria-label="Dismiss" className="shrink-0">
                  <X size={16} strokeWidth={1.5} />
                </button>
              </div>
            </Notice>
          </div>
        )}

        {/* First-run banner */}
        {providerNotReady && (
          <div className="mb-3">
            <Notice tone="amber">
              <div className="flex flex-wrap items-center gap-2">
                <AlertTriangle size={16} strokeWidth={1.5} className="shrink-0" />
                <span className="flex-1">
                  <strong>No model provider is ready.</strong> {provider?.detail ?? "Add an Anthropic API key or sign in to the Claude CLI."}
                </span>
                <Link href="/settings/#agent" className="flex items-center gap-1 px-2 py-1 text-xs font-medium text-fg underline underline-offset-2">
                  <SettingsIcon size={16} strokeWidth={1.5} /> Open Settings
                </Link>
              </div>
            </Notice>
          </div>
        )}

        {/* Transcript */}
        <div ref={listRef} className="min-h-0 flex-1 space-y-5 overflow-y-auto overflow-x-hidden pb-4 pr-1">
          {standaloneApprovals.length > 0 && (
            <div className="space-y-2">
              <div className="px-1 text-[12px] font-medium text-signal">Needs your decision</div>
              {standaloneApprovals.map((a) => (
                <ApprovalCard
                  key={a.id}
                  approval={a}
                  compact
                  onResolved={(r) => setOtherApprovals((prev) => prev.filter((x) => x.id !== r.id))}
                />
              ))}
            </div>
          )}
          {empty && <EmptyState onPick={(s) => setInput(s)} />}
          {transcript.items.map((it) => (
            <TranscriptRow key={it.id} item={it} />
          ))}
          {busy && !transcript.inFlightId &&
            (awaitingApproval ? (
              <div className="flex items-center gap-2 text-sm text-signal">
                <span className="label">Waiting for your approval</span>
                <span className="mono text-fg-2">{awaitingApproval.code}</span>
              </div>
            ) : (
              <div className="flex items-center gap-2.5 text-[13px] text-fg-3">
                <Orb phase="thinking" size={14} /> Thinking…
              </div>
            ))}
          <div ref={endRef} />
        </div>
        {/* One announcement per finished reply, instead of every streamed token. */}
        <div className="sr-only" aria-live="polite">
          {!busy && (liveTurnRef.current || transcript.turns > 0) && transcript.lastFinalText ? `JARVIS replied: ${transcript.lastFinalText.slice(0, 240)}` : ""}
        </div>

        {/* Composer: one glass bar — attach, type, speak, send */}
        <div className="safe-bottom mt-2">
          {sendError && (
            <div className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-danger/35 bg-danger/10 px-3.5 py-2 text-[12px] text-fg">
              <span className="min-w-0 flex-1 break-words">{sendError}</span>
              <button onClick={() => setSendError(null)} aria-label="Dismiss" className="shrink-0 text-fg-3 hover:text-fg">
                <X size={16} strokeWidth={1.75} />
              </button>
            </div>
          )}
          {queued && (
            <div className="mb-2 flex items-center gap-2 rounded-xl border border-rule bg-bg-1 px-3.5 py-2 text-[12px] text-fg-2">
              <span className="shrink-0 font-medium text-fg-3">Queued</span>
              <span className="min-w-0 flex-1 truncate">{queued.text}</span>
              <button
                onClick={() => {
                  setInput((cur) => cur || queued.text);
                  setQueued(null);
                }}
                aria-label="Remove the queued message and put it back in the box"
                title="Remove from queue"
                className="shrink-0 text-fg-3 hover:text-fg"
              >
                <X size={16} strokeWidth={1.75} />
              </button>
            </div>
          )}
          <div className="glass rounded-[26px] p-2 transition-state focus-within:border-rule-strong">
            {images.length > 0 && (
              <div className="flex flex-wrap gap-2 px-1.5 pb-2 pt-1.5">
                {images.map((im, i) => (
                  <div key={i} className="relative">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={im.preview} alt={`attachment ${i + 1}`} className="h-16 w-16 rounded-xl border border-rule object-cover" />
                    <button
                      onClick={() => setImages((prev) => prev.filter((_, j) => j !== i))}
                      aria-label="Remove image"
                      className="glass-solid absolute -right-1.5 -top-1.5 grid h-5 w-5 place-items-center rounded-full text-fg"
                    >
                      <X size={12} strokeWidth={2} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="flex items-end gap-1">
              <Popover
                label="Attach a photo"
                side="top"
                align="start"
                trigger={<Plus size={18} strokeWidth={1.75} />}
                triggerClassName="grid h-10 w-10 shrink-0 place-items-center rounded-full text-fg-2 transition-state hover:bg-bg-2 hover:text-fg"
              >
                {(close) => (
                  <>
                    <label className="flex h-10 cursor-pointer items-center gap-3 rounded-xl px-3 text-[13px] text-fg transition-state hover:bg-bg-2 focus-within:bg-bg-2">
                      <ImagePlus size={16} strokeWidth={1.75} className="text-fg-3" />
                      Choose a photo
                      <input
                        type="file"
                        accept="image/png,image/jpeg,image/gif,image/webp"
                        aria-label="Choose a photo"
                        className="sr-only"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) addImageFile(f);
                          e.target.value = "";
                          close();
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        close();
                        void openCamera();
                      }}
                      className="flex h-10 w-full items-center gap-3 rounded-xl px-3 text-left text-[13px] text-fg transition-state hover:bg-bg-2"
                    >
                      <Camera size={16} strokeWidth={1.75} className="text-fg-3" />
                      Take a photo
                    </button>
                  </>
                )}
              </Popover>
              <input
                ref={camInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void attachPhoto(f);
                  e.target.value = "";
                }}
              />
              <textarea
                ref={taRef}
                value={input}
                rows={1}
                onChange={(e) => {
                  setInput(e.target.value);
                  const el = e.target;
                  el.style.height = "";
                  el.style.height = Math.min(160, el.scrollHeight) + "px";
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    send();
                  }
                }}
                onPaste={onPaste}
                placeholder={listening ? "Listening…" : busy ? (queued ? "Working… one message queued" : "Working… press Enter to queue your next message") : "Message JARVIS"}
                aria-label="Message JARVIS"
                className="no-ring max-h-40 min-h-10 w-full flex-1 resize-none bg-transparent px-1.5 py-2.5 text-[15px] leading-snug text-fg placeholder:text-fg-3"
              />
              {mounted && speechInputSupported() && (
                <button
                  type="button"
                  onClick={toggleMic}
                  title={listening ? "Stop dictating" : "Dictate"}
                  aria-label={listening ? "Stop dictating" : "Dictate"}
                  aria-pressed={listening}
                  className={cn(
                    "grid h-10 w-10 shrink-0 place-items-center rounded-full transition-state",
                    listening ? "bg-danger/15 text-danger" : "text-fg-2 hover:bg-bg-2 hover:text-fg",
                  )}
                >
                  <Mic size={18} strokeWidth={1.75} className={listening ? "animate-pulse" : ""} />
                </button>
              )}
              {busy ? (
                <button type="button" onClick={cancel} title="Stop" aria-label="Stop this reply" className="btn-danger grid h-10 w-10 shrink-0 place-items-center rounded-full transition-state">
                  <Square size={14} strokeWidth={2} fill="currentColor" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => send()}
                  disabled={!input.trim() && images.length === 0}
                  title="Send"
                  aria-label="Send"
                  className="btn-primary grid h-10 w-10 shrink-0 place-items-center rounded-full transition-state disabled:cursor-not-allowed disabled:opacity-35 disabled:saturate-50"
                >
                  <ArrowUp size={18} strokeWidth={2.25} />
                </button>
              )}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------

function ConversationRow({
  c,
  active,
  onSelect,
  onDelete,
  onRename,
}: {
  c: AgentConversation;
  active: boolean;
  onSelect: () => void;
  onDelete?: () => void;
  onRename?: (t: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(c.title ?? "");
  const isMain = c.id === MAIN_CONVERSATION_ID;
  const isPulse = c.id === PULSE_CONVERSATION_ID;
  const label = c.title || (isMain ? "Main" : isPulse ? "Pulse" : "Untitled");
  return (
    <div
      role="option"
      aria-selected={active}
      className={cn(
        "group flex items-center gap-2 rounded-xl px-2.5 py-2 text-sm transition-state",
        active ? "bg-bg-2 text-fg" : "text-fg-2 hover:bg-bg-1 hover:text-fg",
      )}
    >
      <button onClick={onSelect} className="flex min-w-0 flex-1 items-center gap-2 text-left">
        <MessageSquare size={16} strokeWidth={1.75} className={cn("shrink-0", active ? "text-signal" : "text-fg-3")} />
        {editing ? (
          <Input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onBlur={() => {
              setEditing(false);
              if (draft.trim() && draft !== c.title) onRename?.(draft.trim());
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              if (e.key === "Escape") {
                setDraft(c.title ?? "");
                setEditing(false);
              }
            }}
            className="h-6 py-0 text-xs"
          />
        ) : (
          <span className="min-w-0 flex-1">
            <span className="block truncate">{label}</span>
            <span className="block truncate text-[11px] text-fg-3">
              {isMain ? "Shared with your phone and other channels" : c.lastMessageAt ? timeAgo(c.lastMessageAt) : "New"}
            </span>
          </span>
        )}
      </button>
      {!editing && onRename && !isPulse && (
        <button
          onClick={() => {
            setDraft(c.title ?? "");
            setEditing(true);
          }}
          title="Rename"
          aria-label="Rename"
          className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-fg-3 opacity-0 transition-state hover:bg-bg-2 hover:text-fg focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
        >
          <Pencil size={16} strokeWidth={1.5} />
        </button>
      )}
      {onDelete && !isPulse && (
        <button onClick={onDelete} title={isMain ? "Clear history" : "Delete"} className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-fg-3 opacity-0 transition-state hover:bg-danger/15 hover:text-danger focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100" aria-label={isMain ? "Clear history" : "Delete"}>
          <Trash2 size={16} strokeWidth={1.5} />
        </button>
      )}
    </div>
  );
}

function EmptyState({ onPick }: { onPick: (s: string) => void }) {
  const suggestions = [
    "What's on my calendar today?",
    "Summarise my unread email and flag anything urgent.",
    "Set up a protocol that checks the Fox Golf site every morning.",
    "What do you remember about me?",
  ];
  return (
    <div className="flex min-h-full flex-col items-center justify-center px-2 py-8 text-center">
      <Orb phase="idle" size={64} />
      <p className="mt-6 text-[22px] font-semibold tracking-tight text-fg">At your service, sir.</p>
      <p className="mt-1.5 text-[13px] text-fg-3">Ask for anything, or describe a routine and I&apos;ll set it up.</p>
      <div className="mt-7 grid w-full max-w-xl grid-cols-1 gap-2 sm:grid-cols-2">
        {suggestions.map((s) => (
          <button
            key={s}
            onClick={() => onPick(s)}
            className="glass rounded-2xl px-4 py-3 text-left text-[13px] leading-snug text-fg-2 transition-state hover:border-rule-strong hover:text-fg"
          >
            {s}
          </button>
        ))}
      </div>
    </div>
  );
}

function TranscriptRow({ item }: { item: TranscriptItem }) {
  switch (item.kind) {
    case "user":
      return (
        <div className="flex justify-end">
          <div
            className={cn(
              "max-w-[85%] whitespace-pre-wrap rounded-[20px] rounded-br-md border border-rule px-4 py-2.5 text-[15px] leading-relaxed text-fg [overflow-wrap:anywhere]",
              "bg-[linear-gradient(180deg,rgb(255_255_255/0.12),rgb(255_255_255/0.06))] shadow-[inset_0_1px_0_rgb(255_255_255/0.1)]",
              item.pending && "opacity-70",
            )}
          >
            {item.text}
          </div>
        </div>
      );
    case "assistant":
      return <AssistantBubble item={item} />;
    case "approval":
      return <ApprovalCard approval={item.approval} />;
    case "debrief":
      return <DebriefCard protocolId={item.protocolId} />;
    case "error":
      return (
        <div className="flex items-start gap-2.5 rounded-xl border border-danger/35 bg-danger/10 px-3.5 py-2.5 text-[13px] text-fg">
          <AlertTriangle size={16} strokeWidth={1.75} className="mt-0.5 shrink-0 text-danger" /> {item.message}
        </div>
      );
    default:
      return null;
  }
}

function AssistantBubble({ item }: { item: Extract<TranscriptItem, { kind: "assistant" }> }) {
  const showStatus = item.status && item.status !== "succeeded";
  return (
    <div className="flex justify-start">
      <div className="w-full">
        {item.tools.length > 0 && <ToolChipRow tools={item.tools} />}
        {item.thinking && !item.text && item.streaming && (
          <div className="mb-1.5 flex items-center gap-2.5 text-[13px] text-fg-3">
            <Orb phase="thinking" size={14} /> Thinking…
          </div>
        )}
        {(item.text || item.streaming) && (
          <div className="text-[15px] leading-relaxed text-fg [overflow-wrap:anywhere]">
            {item.text ? <Markdown text={item.text} /> : null}
            {item.streaming && <span className="ml-0.5 inline-block h-4 w-[3px] animate-pulse rounded-full bg-signal align-middle motion-reduce:animate-none" />}
          </div>
        )}
        {(showStatus || item.error || item.usage) && (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-fg-3">
            {showStatus && (
              <Pill tone={item.status === "failed" ? "red" : item.status === "refused" ? "amber" : "zinc"}>{item.status}</Pill>
            )}
            {item.error && <span className="text-fg">{item.error}</span>}
            {item.usage && (
              <span title="input / output tokens (cache read)">
                {item.usage.inputTokens.toLocaleString()} in · {item.usage.outputTokens.toLocaleString()} out
                {item.usage.cacheReadTokens ? ` · ${item.usage.cacheReadTokens.toLocaleString()} cached` : ""}
                {item.usage.costUsd != null ? ` · $${item.usage.costUsd.toFixed(4)}` : ""}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** Chips of tools started from this moment on animate in; set when a conversation is opened. */
let chipsLiveSince = Number.POSITIVE_INFINITY;
/** First-mount entrance delays by chip id (StrictMode runs a state initializer twice). */
const chipEntrances = new Map<string, { delay: number; at: number }>();
let chipWaveAt = 0;
const CHIP_STAGGER_MS = 40;
const CHIP_MAX_DELAY_MS = 280;
const CHIP_FLIP: KeyframeAnimationOptions = { duration: 240, easing: "cubic-bezier(0.16, 1, 0.3, 1)" };

/**
 * Entrance delay for a chip's first mount, or null when it renders without one: history,
 * or a later remount. Chips arriving together take consecutive 40ms slots, so a batch
 * reads as one wave rather than separate pops.
 */
function chipEntranceDelay(chip: ToolChip): number | null {
  if (chip.startedAt < chipsLiveSince) return null;
  const now = Date.now();
  const seen = chipEntrances.get(chip.toolUseId);
  if (seen) return now - seen.at < 1000 ? seen.delay : null;
  chipWaveAt = Math.min(Math.max(now, chipWaveAt + CHIP_STAGGER_MS), now + CHIP_MAX_DELAY_MS);
  const delay = chipWaveAt - now;
  chipEntrances.set(chip.toolUseId, { delay, at: now });
  return delay;
}

/**
 * A turn's chips. When one arrives or changes width, the others glide to their new place
 * (FLIP on the wrapper: transform only) instead of jumping. Memoised on `tools`, which keeps
 * its identity across text deltas, so streaming text does not re-measure the row.
 */
const ToolChipRow = memo(function ToolChipRow({ tools }: { tools: ToolChip[] }) {
  const rowRef = useRef<HTMLDivElement>(null);
  const placed = useRef(new Map<string, { x: number; y: number }>());
  const measure = useCallback((animate: boolean) => {
    const row = rowRef.current;
    if (!row) return;
    const flip = animate && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const next = new Map<string, { x: number; y: number }>();
    for (const el of Array.from(row.children) as HTMLElement[]) {
      const id = el.dataset.chip;
      if (!id) continue;
      const at = { x: el.offsetLeft, y: el.offsetTop };
      next.set(id, at);
      const was = placed.current.get(id);
      if (flip && was && (was.x !== at.x || was.y !== at.y)) {
        el.animate([{ transform: `translate(${was.x - at.x}px, ${was.y - at.y}px)` }, { transform: "none" }], CHIP_FLIP);
      }
    }
    placed.current = next;
  }, []);
  useLayoutEffect(() => measure(true));
  // A resize (the window, a chip opened) moves chips with no chip arriving: re-baseline only.
  useEffect(() => {
    const row = rowRef.current;
    if (!row || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure(false));
    ro.observe(row);
    return () => ro.disconnect();
  }, [measure]);
  return (
    <div ref={rowRef} className="relative mb-2.5 flex flex-wrap gap-1.5">
      {tools.map((t) => (
        <ToolChipView key={t.toolUseId} chip={t} />
      ))}
    </div>
  );
});

function ToolChipView({ chip }: { chip: ToolChip }) {
  const [open, setOpen] = useState(false);
  const [enterDelay] = useState(() => chipEntranceDelay(chip));
  // running → ok/error while mounted: the spinner shrinks out as the result draws in. A
  // chip that mounts settled, or settles while history replays (its result predates the
  // page), shows its result without motion.
  const [prevStatus, setPrevStatus] = useState(chip.status);
  const [morph, setMorph] = useState<"none" | "settling" | "settled">("none");
  if (prevStatus !== chip.status) {
    setPrevStatus(chip.status);
    if (prevStatus === "running" && chip.startedAt + (chip.durationMs ?? 0) >= chipsLiveSince) setMorph("settling");
  }
  useEffect(() => {
    if (morph !== "settling") return;
    const t = setTimeout(() => setMorph("settled"), 200);
    return () => clearTimeout(t);
  }, [morph]);
  const running = chip.status === "running";
  const morphed = morph !== "none";
  const tone = running
    ? "border-signal/35 bg-signal/10 text-signal"
    : chip.status === "error"
      ? "border-danger/35 bg-danger/10 text-danger"
      : "border-rule bg-bg-1 text-fg-2";
  const stack = "col-start-1 row-start-1";
  return (
    <div data-chip={chip.toolUseId} className="max-w-full">
      <div
        className={cn(enterDelay != null && "chip-enter")}
        style={enterDelay ? { animationDelay: `${enterDelay}ms` } : undefined}
      >
        <button
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          data-status={chip.status}
          className={cn(
            "tool-chip mono inline-flex h-7 max-w-full items-center gap-1.5 rounded-full border px-2.5 text-[11px] hover:border-rule-strong",
            tone,
            morphed && chip.status === "error" && "chip-shake",
          )}
          title={chip.summary ?? chip.name}
        >
          <span className="grid h-[13px] w-[13px] shrink-0 place-items-center">
            {(running || morph === "settling") && (
              <span className={cn(stack, "flex", !running && "chip-icon-out")}>
                <Spinner className="h-3 w-3" />
              </span>
            )}
            {!running &&
              (chip.status === "ok" ? (
                <Check size={13} strokeWidth={2.25} className={cn(stack, "text-ok", morphed && "chip-icon-in")} />
              ) : (
                <AlertTriangle size={13} strokeWidth={2} className={cn(stack, morphed && "chip-icon-in")} />
              ))}
          </span>
          <span className="mono truncate">{chip.name}</span>
          {chip.durationMs != null && <span className={cn("opacity-60", morphed && "chip-fade-in")}>{fmtMs(chip.durationMs)}</span>}
        </button>
      </div>
      <>
        {open && (
          <div
            className="overflow-hidden"
          >
            <div className="well mt-1.5 space-y-1.5 rounded-xl p-3 text-xs">
              {chip.summary && <div className={cn("whitespace-pre-wrap break-words", chip.status === "error" ? "text-fg" : "text-fg")}>{chip.summary}</div>}
              {chip.input !== undefined && (
                <Expandable summary="input">
                  <JsonView value={chip.input} maxHeight="max-h-40" />
                </Expandable>
              )}
              {chip.status === "running" && <div className="text-fg-3">running…</div>}
            </div>
          </div>
        )}
      </>
    </div>
  );
}
