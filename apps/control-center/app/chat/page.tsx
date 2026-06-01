"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Send, Mic, Volume2, VolumeX, Plus, Wrench, Sparkles, Trash2 } from "lucide-react";
import { chatChannel, type ChatMessage, type ChatSession } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useChannelEvents } from "@/lib/ws";
import { speechInputSupported, speak, stopSpeaking, createRecognizer } from "@/lib/voice";
import { Card, Button, Input, Select, Spinner, cn } from "@/components/ui";

export default function ChatPage() {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [speakOn, setSpeakOn] = useState(false);
  const [listening, setListening] = useState(false);
  const lastHandled = useRef(0);
  const recognizerRef = useRef<ReturnType<typeof createRecognizer> | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const channel = sessionId ? chatChannel(sessionId) : null;
  const events = useChannelEvents(channel);

  const loadSessions = useCallback(async () => {
    const s = await api.chatSessions().catch(() => [] as ChatSession[]);
    setSessions(s);
    return s;
  }, []);

  // Pick or create a session on mount.
  useEffect(() => {
    loadSessions().then((s) => {
      if (s.length) setSessionId(s[0].id);
      else api.createChatSession().then((ns) => { setSessionId(ns.id); loadSessions(); }).catch(() => {});
    });
  }, [loadSessions]);

  const loadMessages = useCallback(() => {
    if (!sessionId) return;
    api.chatSession(sessionId).then((d) => setMessages(d.messages)).catch(() => {});
  }, [sessionId]);

  useEffect(() => {
    lastHandled.current = 0;
    setMessages([]);
    loadMessages();
  }, [sessionId, loadMessages]);

  // The currently-streaming turn = events after the last turn_start.
  const turn = useMemo(() => {
    let start = -1;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === "notification" && (events[i].payload as any)?.kind === "turn_start") {
        start = i;
        break;
      }
    }
    const slice = start >= 0 ? events.slice(start) : [];
    return {
      text: slice.filter((e) => e.type === "assistant").map((e) => (e.payload as any).text).join("\n"),
      tools: slice.filter((e) => e.type === "tool_use").map((e) => (e.payload as any).name as string),
    };
  }, [events]);

  // React to terminal status: reload history + optionally speak.
  useEffect(() => {
    for (const e of events) {
      if (e.type !== "status" || e.seq <= lastHandled.current) continue;
      const st = (e.payload as any)?.status;
      if (st === "succeeded" || st === "failed" || st === "cancelled") {
        lastHandled.current = e.seq;
        setSending(false);
        const finalText = turn.text;
        if (speakOn && finalText) speak(finalText);
        loadMessages();
        loadSessions(); // refresh titles (first message names the session)
      }
    }
  }, [events, turn.text, speakOn, loadMessages, loadSessions]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, turn.text]);

  async function send() {
    const text = input.trim();
    if (!text || !sessionId || sending) return;
    setInput("");
    setSending(true);
    setMessages((m) => [
      ...m,
      { id: -Date.now(), sessionId, role: "user", content: { text }, createdAt: Date.now() },
    ]);
    try {
      await api.sendChatMessage(sessionId, text);
    } catch (e) {
      setSending(false);
      setMessages((m) => [
        ...m,
        { id: -Date.now(), sessionId, role: "assistant", content: { text: `⚠️ ${(e as Error).message}` }, createdAt: Date.now() },
      ]);
    }
  }

  async function newChat() {
    stopSpeaking();
    try {
      const ns = await api.createChatSession();
      await loadSessions();
      setSessionId(ns.id);
    } catch {
      /* ignore */
    }
  }

  async function deleteSession() {
    if (!sessionId) return;
    stopSpeaking();
    await api.deleteChatSession(sessionId).catch(() => {});
    const s = await loadSessions();
    if (s.length) setSessionId(s[0].id);
    else {
      const ns = await api.createChatSession().catch(() => null);
      if (ns) {
        setSessionId(ns.id);
        loadSessions();
      }
    }
  }

  function toggleMic() {
    if (listening) {
      recognizerRef.current?.stop();
      return;
    }
    const rec = createRecognizer(
      (t, final) => {
        setInput(t);
        if (final) {
          recognizerRef.current?.stop();
        }
      },
      () => setListening(false),
    );
    if (!rec) return;
    recognizerRef.current = rec;
    setListening(true);
    rec.start();
  }

  return (
    <div className="mx-auto flex h-[calc(100vh-9rem)] max-w-3xl flex-col">
      <div className="mb-4 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="grid h-9 w-9 place-items-center rounded-xl bg-gradient-to-br from-indigo-400 to-violet-600 text-white">
            <Sparkles size={18} />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-white">JARVIS</h1>
            <p className="text-xs text-zinc-500">Ask me anything · I can launch jobs & manage tasks</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {sessions.length > 1 && (
            <Select
              value={sessionId ?? ""}
              onChange={(e) => setSessionId(e.target.value)}
              className="h-8 w-40 py-0 text-xs"
            >
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title || "New chat"}
                </option>
              ))}
            </Select>
          )}
          <Button variant="ghost" size="sm" onClick={deleteSession} title="Delete this chat">
            <Trash2 size={14} />
          </Button>
          <Button variant="ghost" size="sm" onClick={newChat}>
            <Plus size={14} className="mr-1 inline" /> New
          </Button>
        </div>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto pr-1">
        {messages.length === 0 && !sending && (
          <div className="mt-10 text-center text-sm text-zinc-500">
            <p className="mb-3">Try:</p>
            <div className="flex flex-col items-center gap-2">
              {[
                "What are my open tasks?",
                "Add a task to call the supplier tomorrow",
                "List my projects",
              ].map((s) => (
                <button
                  key={s}
                  onClick={() => setInput(s)}
                  className="rounded-full border border-white/10 px-3 py-1.5 text-xs text-zinc-300 hover:bg-white/5"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m) => (
          <Bubble key={m.id} role={m.role} text={m.content.text ?? ""} tools={m.content.tools?.map((t) => t.name)} />
        ))}

        {sending && (turn.text || turn.tools.length > 0) && (
          <Bubble role="assistant" text={turn.text} tools={turn.tools} streaming />
        )}
        {sending && !turn.text && turn.tools.length === 0 && (
          <div className="flex items-center gap-2 text-sm text-zinc-500">
            <Spinner /> JARVIS is thinking…
          </div>
        )}
        <div ref={endRef} />
      </div>

      <div className="mt-4 flex items-center gap-2 safe-bottom">
        <Button
          variant={speakOn ? "primary" : "ghost"}
          size="md"
          title="Read replies aloud"
          onClick={() => {
            stopSpeaking();
            setSpeakOn((v) => !v);
          }}
        >
          {speakOn ? <Volume2 size={16} /> : <VolumeX size={16} />}
        </Button>
        {speechInputSupported() && (
          <Button variant={listening ? "danger" : "ghost"} size="md" title="Voice input" onClick={toggleMic}>
            <Mic size={16} className={listening ? "animate-pulse" : ""} />
          </Button>
        )}
        <Input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") send();
          }}
          placeholder={listening ? "Listening…" : "Message JARVIS…"}
        />
        <Button onClick={send} disabled={!input.trim() || sending}>
          <Send size={16} />
        </Button>
      </div>
    </div>
  );
}

function Bubble({
  role,
  text,
  tools,
  streaming,
}: {
  role: "user" | "assistant";
  text: string;
  tools?: string[];
  streaming?: boolean;
}) {
  const isUser = role === "user";
  return (
    <div className={cn("flex", isUser ? "justify-end" : "justify-start")}>
      <div className={cn("max-w-[85%]", isUser ? "" : "w-full")}>
        {tools && tools.length > 0 && (
          <div className="mb-1.5 flex flex-wrap gap-1.5">
            {tools.map((t, i) => (
              <span
                key={i}
                className="inline-flex items-center gap-1 rounded-md bg-violet-500/15 px-2 py-0.5 text-[11px] text-violet-200"
              >
                <Wrench size={11} /> {t}
              </span>
            ))}
          </div>
        )}
        {text && (
          <div
            className={cn(
              "whitespace-pre-wrap rounded-2xl px-4 py-2.5 text-sm",
              isUser
                ? "rounded-br-sm bg-indigo-500/20 text-indigo-100"
                : "rounded-bl-sm bg-white/5 text-zinc-100",
            )}
          >
            {text}
            {streaming && <span className="ml-0.5 inline-block h-3 w-1.5 animate-pulse bg-zinc-400 align-middle" />}
          </div>
        )}
      </div>
    </div>
  );
}
