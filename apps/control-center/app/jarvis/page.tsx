"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { AnimatePresence, motion } from "framer-motion";
import {
  Send,
  Mic,
  Volume2,
  VolumeX,
  Plus,
  Wrench,
  Sparkles,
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
  Ear,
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
import { useChannelEvents, useGlobalEvents, unwrapApproval } from "@/lib/ws";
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
import { Markdown } from "@/components/Markdown";
import { ApprovalCard } from "@/components/ApprovalCard";
import { DebriefCard } from "@/components/DebriefCard";
import { CallSheet } from "@/components/CallSheet";
import { Pill, Expandable, JsonView, fmtMs, Notice } from "@/components/mk2";
import { timeAgo } from "@/lib/format";
import {
  EMPTY_TRANSCRIPT,
  reduceJobEvent,
  buildTranscript,
  addPendingUser,
  type TranscriptState,
  type TranscriptItem,
  type ToolChip,
} from "@/lib/transcript";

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
  const [convMenu, setConvMenu] = useState(false);
  // Speech APIs only exist in the browser; gate on mount to keep the static
  // export's hydration consistent.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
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
  const base = useTranscript(events);

  // Optimistic user bubble until the daemon echoes it back as user_message.
  const transcript = useMemo(() => {
    if (!pending) return base;
    const echoed = base.items.some((it) => it.kind === "user" && !it.pending && it.text === pending.text && it.at >= pending.at - 60_000);
    return echoed ? base : addPendingUser(base, pending.text, pending.at);
  }, [base, pending]);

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
    let alive = true;
    api
      .agentConversation(activeId, 1)
      .then((d) => alive && setServerBusy(!!d.busy))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [activeId]);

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

  // Voice out. A voice-initiated turn (mic button, phone ears) is always answered aloud.
  useEffect(() => {
    const t = base.lastFinalText;
    if (!t || base.busy) return;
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

  // Autoscroll when near the bottom.
  const lastLen = useRef(0);
  useEffect(() => {
    const el = listRef.current;
    const nearBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 160;
    if (nearBottom || transcript.items.length !== lastLen.current) endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    lastLen.current = transcript.items.length;
  }, [transcript]);

  // ---- actions -------------------------------------------------------------
  const send = useCallback(
    async (override?: string, opts: { voice?: boolean } = {}) => {
      const text = (override ?? input).trim();
      if ((!text && images.length === 0) || busy) return;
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
    [input, images, busy, activeId],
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
    <div className="mx-auto flex h-[calc(100dvh-11rem)] max-w-6xl gap-5 md:h-[calc(100dvh-7.5rem)]">
      <CallSheet initialCallId={incomingCallId} />
      {camStream && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/80 p-4" role="dialog" aria-label="Camera">
          <div className="w-full max-w-lg rounded-2xl border border-white/10 bg-zinc-900 p-3">
            <video ref={camVideoRef} autoPlay playsInline muted className="aspect-video w-full rounded-xl bg-black object-cover" />
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setCamStream(null)}>Cancel</Button>
              <Button onClick={() => void snapCamera()} title="Capture">
                <Camera size={16} /> Capture
              </Button>
            </div>
          </div>
        </div>
      )}
      {/* Conversation list — desktop */}
      <aside className="hidden w-60 shrink-0 flex-col lg:flex">
        <div className="mb-3 flex items-center justify-between px-1">
          <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Conversations</span>
          <button onClick={newConversation} title="New conversation" className="rounded-lg p-1 text-zinc-400 hover:bg-white/5 hover:text-white">
            <Plus size={16} />
          </button>
        </div>
        {convError && <div className="mb-2 text-xs text-red-300">{convError}</div>}
        <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto pr-1">
          {conversations.length === 0 && !convError && (
            <ConversationRow
              c={{ id: MAIN_CONVERSATION_ID, title: "Main", channelOrigin: null, summary: null, createdAt: 0, updatedAt: 0 }}
              active
              onSelect={() => {}}
            />
          )}
          {conversations.map((c) => (
            <ConversationRow
              key={c.id}
              c={c}
              active={c.id === activeId}
              onSelect={() => setActiveId(c.id)}
              onDelete={() => deleteConversation(c.id)}
              onRename={(t) => renameConversation(c.id, t)}
            />
          ))}
        </div>
      </aside>

      {/* Chat column */}
      <section className="flex min-w-0 flex-1 flex-col">
        {/* Header */}
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <div className="relative h-9 w-9 shrink-0" aria-live="polite" aria-label={speaking ? "JARVIS is speaking" : undefined}>
              {speaking && (
                <>
                  <span aria-hidden className="absolute inset-0 animate-ping rounded-xl bg-indigo-400/40 [animation-duration:1.6s]" />
                  <span aria-hidden className="absolute -inset-1 rounded-2xl bg-indigo-400/20 blur-md animate-pulse" />
                </>
              )}
              <div
                className={cn(
                  "relative grid h-9 w-9 place-items-center rounded-xl bg-gradient-to-br from-indigo-400 to-violet-600 text-white shadow-lg shadow-indigo-500/20 transition-shadow",
                  speaking && "shadow-indigo-400/50 ring-2 ring-indigo-300/50",
                )}
              >
                <Sparkles size={18} />
              </div>
            </div>
            <div className="min-w-0">
              <button
                onClick={() => setConvMenu((v) => !v)}
                className="flex max-w-full items-center gap-1 text-left text-base font-semibold text-white lg:pointer-events-none"
                aria-haspopup="listbox"
                aria-expanded={convMenu}
              >
                <span className="truncate">{title}</span>
                <ChevronDown size={14} className="shrink-0 text-zinc-500 lg:hidden" />
              </button>
              <p className="truncate text-[11px] text-zinc-500">
                {provider ? (
                  provider.ready ? (
                    <>
                      <span className="text-emerald-400">●</span> {provider.label}
                      {provider.model ? ` · ${provider.model}` : ""}
                    </>
                  ) : (
                    <>
                      <span className="text-red-400">●</span> no provider
                    </>
                  )
                ) : (
                  "connecting…"
                )}
                {active?.channelOrigin && active.channelOrigin !== "web" ? ` · from ${active.channelOrigin}` : ""}
                {earsOn && (
                  <span className={cn("ml-1", earsState === "error" ? "text-red-300" : earsState === "capturing" ? "text-indigo-200" : "text-zinc-400")}>
                    {" · "}
                    {earsState === "capturing"
                      ? earsHeard
                        ? `hearing: “${earsHeard}”`
                        : "listening…"
                      : earsState === "paused"
                        ? "ears paused while I speak"
                        : earsState === "error"
                          ? earsDetail ?? "ears unavailable"
                          : `listening for “${presenceRef.current.wakeWord}”`}
                  </span>
                )}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {mounted && earsSupported() && (
              <Button
                variant={earsOn ? "primary" : "ghost"}
                size="sm"
                title={earsOn ? `Listening for “${presenceRef.current.wakeWord}” — tap to stop` : `Listen for “${presenceRef.current.wakeWord}” while this page is open`}
                onClick={toggleEars}
                className={cn(earsOn && earsState === "capturing" && "ring-2 ring-indigo-300/60")}
                aria-pressed={earsOn}
              >
                <Ear size={15} className={cn(earsOn && earsState === "listening" && "animate-pulse")} />
                <span className="sr-only">{earsOn ? "Stop listening for the wake word" : "Listen for the wake word"}</span>
              </Button>
            )}
            {mounted && speechOutputSupported() && speaking && (
              <Button variant="ghost" size="sm" title="Stop speaking" onClick={() => stopSpeaking()} className="text-indigo-200">
                <Square size={13} />
                <span className="sr-only">Stop speaking</span>
              </Button>
            )}
            {mounted && speechOutputSupported() && (
              <Button
                variant={speakOn ? "primary" : "ghost"}
                size="sm"
                title={speakOn ? "Voice replies on" : "Read replies aloud"}
                onClick={toggleSpeak}
                className={cn(speaking && "ring-2 ring-indigo-300/60")}
              >
                {speakOn ? <Volume2 size={15} className={cn(speaking && "animate-pulse")} /> : <VolumeX size={15} />}
                <span className="sr-only">{speakOn ? "Voice replies on" : "Read replies aloud"}</span>
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={newConversation} title="New conversation">
              <Plus size={15} className="sm:mr-1" />
              <span className="hidden sm:inline">New</span>
            </Button>
          </div>
        </div>

        {/* Mobile conversation picker */}
        <AnimatePresence>
          {convMenu && (
            <motion.div
              initial={{ opacity: 0, y: -6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              className="glass mb-3 rounded-2xl p-2 lg:hidden"
              role="listbox"
            >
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
              {conversations.length === 0 && <div className="px-2 py-1 text-xs text-zinc-500">Only the main conversation so far.</div>}
            </motion.div>
          )}
        </AnimatePresence>

        {/* Phone ears: how it behaves (iOS Safari especially) */}
        {earsOn && (earsHelp || earsState === "error") && (
          <div className="mb-3">
            <Notice tone={earsState === "error" ? "amber" : "indigo"}>
              <div className="flex items-start gap-2">
                <CircleHelp size={14} className="mt-0.5 shrink-0" />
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
                  <X size={14} />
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
                <AlertTriangle size={14} className="shrink-0" />
                <span className="flex-1">
                  <strong>No model provider is ready.</strong> {provider?.detail ?? "Add an Anthropic API key or sign in to the Claude CLI."}
                </span>
                <Link href="/settings" className="flex items-center gap-1 rounded-lg bg-amber-400/20 px-2 py-1 text-xs font-medium text-amber-100 hover:bg-amber-400/30">
                  <SettingsIcon size={12} /> Open Settings
                </Link>
              </div>
            </Notice>
          </div>
        )}

        {/* Transcript */}
        <div ref={listRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1" aria-live="polite">
          {standaloneApprovals.length > 0 && (
            <div className="space-y-2">
              <div className="px-1 text-[10px] font-semibold uppercase tracking-wider text-amber-200/80">Needs your decision</div>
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
          {busy && !transcript.inFlightId && (
            <div className="flex items-center gap-2 text-sm text-zinc-500">
              <Spinner /> JARVIS is thinking…
            </div>
          )}
          <div ref={endRef} />
        </div>

        {/* Composer */}
        <div className="safe-bottom mt-3">
          {sendError && (
            <div className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-200">
              <span className="min-w-0 flex-1 break-words">{sendError}</span>
              <button onClick={() => setSendError(null)} aria-label="Dismiss" className="shrink-0">
                <X size={14} />
              </button>
            </div>
          )}
          {images.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-2">
              {images.map((im, i) => (
                <div key={i} className="relative">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={im.preview} alt={`attachment ${i + 1}`} className="h-16 w-16 rounded-lg border border-white/10 object-cover" />
                  <button
                    onClick={() => setImages((prev) => prev.filter((_, j) => j !== i))}
                    aria-label="Remove image"
                    className="absolute -right-1.5 -top-1.5 grid h-5 w-5 place-items-center rounded-full bg-zinc-800 text-zinc-200 shadow"
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="flex items-end gap-2">
            {mounted && speechInputSupported() && (
              <Button variant={listening ? "danger" : "ghost"} size="md" title="Voice input" onClick={toggleMic} className="shrink-0">
                <Mic size={16} className={listening ? "animate-pulse" : ""} />
              </Button>
            )}
            <label className="shrink-0 cursor-pointer" title="Attach image">
              <span className="inline-flex rounded-xl border border-white/10 bg-white/5 px-3.5 py-2 text-sm text-zinc-200 hover:bg-white/10">
                <ImagePlus size={16} />
              </span>
              <input
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) addImageFile(f);
                  e.target.value = "";
                }}
              />
            </label>
            <button type="button" onClick={openCamera} title="Take a photo" aria-label="Take a photo" className="inline-flex shrink-0 rounded-xl border border-white/10 bg-white/5 px-3.5 py-2 text-sm text-zinc-200 hover:bg-white/10">
              <Camera size={16} />
            </button>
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
              placeholder={listening ? "Listening…" : busy ? "JARVIS is working… (you can queue a message)" : earsOn ? `Message JARVIS… or say “${presenceRef.current.wakeWord}”` : "Message JARVIS…"}
              aria-label="Message JARVIS"
              className="max-h-40 min-h-[40px] w-full flex-1 resize-none rounded-xl border border-white/10 bg-black/30 px-3 py-2 text-sm text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-indigo-400/60"
            />
            {busy ? (
              <Button variant="danger" onClick={cancel} title="Cancel this turn" className="shrink-0">
                <Square size={16} />
              </Button>
            ) : (
              <Button onClick={() => send()} disabled={!input.trim() && images.length === 0} title="Send (Enter)" className="shrink-0">
                <Send size={16} />
              </Button>
            )}
          </div>
          <div className="mt-1.5 hidden text-[10px] text-zinc-600 sm:block">
            Enter to send · Shift+Enter for a new line · paste an image or take a photo to attach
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
        "group flex items-center gap-2 rounded-xl px-2.5 py-2 text-sm transition",
        active ? "bg-white/10 text-white" : "text-zinc-400 hover:bg-white/5 hover:text-zinc-200",
      )}
    >
      <button onClick={onSelect} className="flex min-w-0 flex-1 items-center gap-2 text-left">
        <MessageSquare size={14} className={cn("shrink-0", active ? "text-indigo-300" : "text-zinc-600")} />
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
            <span className="block truncate text-[10px] text-zinc-500">
              {isMain ? "shared across channels" : c.lastMessageAt ? timeAgo(c.lastMessageAt) : c.channelOrigin ?? ""}
              {c.messageCount ? ` · ${c.messageCount}` : ""}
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
          className="hidden text-zinc-600 hover:text-zinc-200 group-hover:block"
        >
          <Pencil size={12} />
        </button>
      )}
      {onDelete && !isPulse && (
        <button onClick={onDelete} title={isMain ? "Clear history" : "Delete"} className="hidden text-zinc-600 hover:text-red-400 group-hover:block">
          <Trash2 size={12} />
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
    <div className="mt-8 text-center text-sm text-zinc-500">
      <div className="mx-auto mb-4 grid h-14 w-14 place-items-center rounded-2xl bg-gradient-to-br from-indigo-400/30 to-violet-600/30 text-indigo-200">
        <Sparkles size={26} />
      </div>
      <p className="text-zinc-300">At your service, sir.</p>
      <p className="mt-1 text-xs">Ask anything, or describe a routine and I&apos;ll propose a Protocol.</p>
      <div className="mx-auto mt-4 flex max-w-md flex-col items-stretch gap-2">
        {suggestions.map((s) => (
          <button
            key={s}
            onClick={() => onPick(s)}
            className="rounded-xl border border-white/10 px-3 py-2 text-left text-xs text-zinc-300 transition hover:border-indigo-400/40 hover:bg-white/5"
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
              "max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-indigo-500/20 px-4 py-2.5 text-sm text-indigo-50",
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
        <div className="flex items-start gap-2 rounded-xl border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-200">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" /> {item.message}
        </div>
      );
    default:
      return null;
  }
}

function AssistantBubble({ item }: { item: Extract<TranscriptItem, { kind: "assistant" }> }) {
  const showStatus = item.status && item.status !== "succeeded";
  return (
    <motion.div initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} className="flex justify-start">
      <div className="w-full max-w-[95%]">
        {item.tools.length > 0 && (
          <div className="mb-1.5 flex flex-wrap gap-1.5">
            {item.tools.map((t) => (
              <ToolChipView key={t.toolUseId} chip={t} />
            ))}
          </div>
        )}
        {item.thinking && !item.text && item.streaming && (
          <div className="mb-1.5 text-xs italic text-zinc-500">thinking…</div>
        )}
        {(item.text || item.streaming) && (
          <div className="rounded-2xl rounded-bl-sm bg-white/5 px-4 py-2.5 text-sm text-zinc-100">
            {item.text ? <Markdown text={item.text} /> : null}
            {item.streaming && <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-indigo-300 align-middle" />}
          </div>
        )}
        {(showStatus || item.error || item.usage) && (
          <div className="mt-1 flex flex-wrap items-center gap-2 text-[10px] text-zinc-500">
            {showStatus && (
              <Pill tone={item.status === "failed" ? "red" : item.status === "refused" ? "amber" : "zinc"}>{item.status}</Pill>
            )}
            {item.error && <span className="text-red-300">{item.error}</span>}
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
    </motion.div>
  );
}

function ToolChipView({ chip }: { chip: ToolChip }) {
  const [open, setOpen] = useState(false);
  const tone =
    chip.status === "running"
      ? "border-violet-400/30 bg-violet-500/15 text-violet-100"
      : chip.status === "error"
        ? "border-red-400/30 bg-red-500/10 text-red-200"
        : "border-white/10 bg-white/5 text-zinc-200";
  return (
    <div className="max-w-full">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={cn("inline-flex max-w-full items-center gap-1.5 rounded-lg border px-2 py-0.5 text-[11px] transition hover:brightness-110", tone)}
        title={chip.summary ?? chip.name}
      >
        {chip.status === "running" ? <Spinner className="h-3 w-3 border-violet-200/40 border-t-violet-100" /> : chip.status === "ok" ? <Check size={11} /> : <AlertTriangle size={11} />}
        <Wrench size={11} className="shrink-0 opacity-70" />
        <span className="mono truncate">{chip.name}</span>
        {chip.durationMs != null && <span className="opacity-60">{fmtMs(chip.durationMs)}</span>}
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="overflow-hidden"
          >
            <div className="mt-1.5 space-y-1.5 rounded-xl border border-white/10 bg-black/30 p-2.5 text-xs">
              {chip.summary && <div className={cn("whitespace-pre-wrap break-words", chip.status === "error" ? "text-red-200" : "text-zinc-200")}>{chip.summary}</div>}
              {chip.input !== undefined && (
                <Expandable summary="input">
                  <JsonView value={chip.input} maxHeight="max-h-40" />
                </Expandable>
              )}
              {chip.status === "running" && <div className="text-zinc-500">running…</div>}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
