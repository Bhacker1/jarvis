"use client";
import { useEffect, useRef, useState } from "react";
import type { JobEvent, GlobalEvent } from "@jarvis/shared";

export function wsUrl(): string {
  const env = process.env.NEXT_PUBLIC_DAEMON_URL;
  if (env) return env.replace(/^http/, "ws") + "/ws";
  if (typeof window !== "undefined") {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    return `${proto}://${location.host}/ws`;
  }
  return "ws://127.0.0.1:4321/ws";
}

type Listener = (msg: any) => void;

/** Singleton reconnecting socket shared across hooks/components. */
class Socket {
  private ws: WebSocket | null = null;
  private listeners = new Set<Listener>();
  private jobSubs = new Set<string>();
  private global = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  private ensure() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    this.connect();
  }
  private connect() {
    try {
      this.ws = new WebSocket(wsUrl());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws.onopen = () => {
      if (this.global) this.rawSend({ type: "subscribe_global" });
      for (const j of this.jobSubs) this.rawSend({ type: "subscribe", jobId: j });
    };
    this.ws.onmessage = (e) => {
      let m: any;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      for (const l of this.listeners) l(m);
    };
    this.ws.onclose = () => this.scheduleReconnect();
    this.ws.onerror = () => {
      try {
        this.ws?.close();
      } catch {
        /* ignore */
      }
    };
  }
  private scheduleReconnect() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), 1500);
  }
  private rawSend(o: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(o));
  }

  on(l: Listener) {
    this.listeners.add(l);
    this.ensure();
    return () => {
      this.listeners.delete(l);
    };
  }
  subscribeJob(jobId: string, after = 0) {
    this.jobSubs.add(jobId);
    this.ensure();
    this.rawSend({ type: "subscribe", jobId, after });
  }
  unsubscribeJob(jobId: string) {
    this.jobSubs.delete(jobId);
    this.rawSend({ type: "unsubscribe", jobId });
  }
  subscribeGlobal() {
    this.global = true;
    this.ensure();
    this.rawSend({ type: "subscribe_global" });
  }
  input(jobId: string, text: string) {
    this.rawSend({ type: "job_input", jobId, text });
  }
}

let socket: Socket | null = null;
export function getSocket(): Socket {
  if (!socket) socket = new Socket();
  return socket;
}

/** Live + replayed events for a job OR channel (e.g. chat:<id>, health:ingest),
 *  de-duped and ordered by seq. */
export function useChannelEvents(channel: string | null) {
  const [events, setEvents] = useState<JobEvent[]>([]);
  useEffect(() => {
    if (!channel) return;
    setEvents([]);
    const s = getSocket();
    const seen = new Set<number>();
    const off = s.on((m) => {
      if (m.type === "job_event" && m.event.jobId === channel) {
        if (seen.has(m.event.seq)) return;
        seen.add(m.event.seq);
        setEvents((prev) => [...prev, m.event].sort((a, b) => a.seq - b.seq));
      }
    });
    s.subscribeJob(channel, 0);
    return () => {
      off();
      s.unsubscribeJob(channel);
    };
  }, [channel]);
  return events;
}

export function useGlobal(onEvent: (e: GlobalEvent) => void) {
  const cb = useRef(onEvent);
  cb.current = onEvent;
  useEffect(() => {
    const s = getSocket();
    const off = s.on((m) => {
      if (m.type === "global") cb.current(m.event);
    });
    s.subscribeGlobal();
    return off;
  }, []);
}

export function sendJobInput(jobId: string, text: string) {
  getSocket().input(jobId, text);
}
