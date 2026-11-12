"use client";
import { useEffect, useRef, useState } from "react";
import type { JobEvent, GlobalEvent, Approval } from "@jarvis/shared";

/**
 * The daemon broadcasts approvals as `hub.global("approval", { approval })`.
 * Unwrap that envelope, tolerating a bare Approval for forward/backward compat.
 */
export function unwrapApproval(data: unknown): Approval | undefined {
  if (!data || typeof data !== "object") return undefined;
  const env = data as { approval?: unknown; id?: unknown };
  const a = (env.approval && typeof env.approval === "object" ? env.approval : data) as Partial<Approval>;
  return typeof a.id === "string" && a.id ? (a as Approval) : undefined;
}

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

/** Singleton reconnecting socket shared across hooks/components.
 *
 *  Channels (`jobId`) are plain strings: Mark I jobs (`<jobId>`), chat
 *  (`chat:<id>`), health ingest (`health:ingest`) and Mark II agent
 *  conversations (`agent:<conversationId>`). On reconnect every channel is
 *  re-subscribed with the highest seq we have seen so the daemon replays only
 *  what was missed. */
class Socket {
  private ws: WebSocket | null = null;
  private listeners = new Set<Listener>();
  /** channel → highest seq seen (for replay on reconnect). */
  private jobSubs = new Map<string, number>();
  private global = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private statusListeners = new Set<(open: boolean) => void>();
  open = false;

  private ensure() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    this.connect();
  }
  private connect() {
    if (typeof WebSocket === "undefined") return;
    try {
      this.ws = new WebSocket(wsUrl());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws.onopen = () => {
      this.setOpen(true);
      if (this.global) this.rawSend({ type: "subscribe_global" });
      for (const [j, after] of this.jobSubs) this.rawSend({ type: "subscribe", jobId: j, after });
    };
    this.ws.onmessage = (e) => {
      let m: any;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      if (m?.type === "job_event" && m.event?.jobId && typeof m.event.seq === "number") {
        const prev = this.jobSubs.get(m.event.jobId);
        if (prev !== undefined && m.event.seq > prev) this.jobSubs.set(m.event.jobId, m.event.seq);
      }
      for (const l of this.listeners) {
        try {
          l(m);
        } catch {
          /* a bad listener must not break the others */
        }
      }
    };
    this.ws.onclose = () => {
      this.setOpen(false);
      this.scheduleReconnect();
    };
    this.ws.onerror = () => {
      try {
        this.ws?.close();
      } catch {
        /* ignore */
      }
    };
  }
  private setOpen(v: boolean) {
    if (this.open === v) return;
    this.open = v;
    for (const l of this.statusListeners) l(v);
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
  onStatus(l: (open: boolean) => void) {
    this.statusListeners.add(l);
    return () => {
      this.statusListeners.delete(l);
    };
  }
  subscribeJob(jobId: string, after = 0) {
    const prev = this.jobSubs.get(jobId);
    this.jobSubs.set(jobId, prev !== undefined ? Math.max(prev, after) : after);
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

/** Live + replayed events for a job OR channel (e.g. chat:<id>, health:ingest,
 *  agent:<conversationId>), de-duped and ordered by seq.
 *
 *  `after` is the seq to replay from (0 = everything the daemon has kept; for
 *  agent channels that is the persisted history as user_message /
 *  assistant_message events). Changing `channel` resets the list. */
export function useChannelEvents(channel: string | null, after = 0) {
  const [events, setEvents] = useState<JobEvent[]>([]);
  useEffect(() => {
    if (!channel) {
      setEvents([]);
      return;
    }
    setEvents([]);
    const s = getSocket();
    const seen = new Set<number>();
    const off = s.on((m) => {
      if (m.type === "job_event" && m.event?.jobId === channel) {
        if (seen.has(m.event.seq)) return;
        seen.add(m.event.seq);
        setEvents((prev) => {
          // Fast path: append when already in order.
          if (prev.length === 0 || prev[prev.length - 1].seq < m.event.seq) return [...prev, m.event];
          return [...prev, m.event].sort((a, b) => a.seq - b.seq);
        });
      }
    });
    s.subscribeJob(channel, after);
    return () => {
      off();
      s.unsubscribeJob(channel);
    };
  }, [channel, after]);
  return events;
}

/** Subscribe to the daemon's global stream. The callback always sees the latest
 *  closure (no re-subscribe on re-render). */
export function useGlobal(onEvent: (e: GlobalEvent) => void) {
  const cb = useRef(onEvent);
  cb.current = onEvent;
  useEffect(() => {
    const s = getSocket();
    const off = s.on((m) => {
      if (m.type === "global" && m.event) cb.current(m.event);
    });
    s.subscribeGlobal();
    return off;
  }, []);
}

/** Global events filtered by kind (envelope `{type:"global", event:{kind,data,at}}`).
 *  Pass no kinds to receive everything. Mark II kinds: approval, pulse, event,
 *  protocol_run, protocol_debrief, protocol_status {protocol, deleted?}, channel_pairing,
 *  connector_status {connectorId, state, detail?, missing?}, notification, memory_warning;
 *  Mark I: job_created, job_status. */
export function useGlobalEvents(kinds: string[] | undefined, onEvent: (e: GlobalEvent) => void) {
  const key = kinds ? kinds.join("|") : "";
  const cb = useRef(onEvent);
  cb.current = onEvent;
  const kindsRef = useRef<Set<string> | null>(null);
  useEffect(() => {
    kindsRef.current = kinds && kinds.length ? new Set(kinds) : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => {
    const s = getSocket();
    const off = s.on((m) => {
      if (m.type !== "global" || !m.event) return;
      const set = kindsRef.current;
      if (set && !set.has(m.event.kind)) return;
      cb.current(m.event);
    });
    s.subscribeGlobal();
    return off;
  }, []);
}

/** Connection state of the shared socket (for a tiny "live" indicator). */
export function useSocketOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const s = getSocket();
    setOpen(s.open);
    return s.onStatus(setOpen);
  }, []);
  return open;
}

export function sendJobInput(jobId: string, text: string) {
  getSocket().input(jobId, text);
}

/** Every raw server message on the shared socket (job_event on any subscribed
 *  channel + global events). Subscribes to the global stream. Additive helper
 *  for the shell's agent-state header and trace rail. */
export function useSocketMessages(onMessage: (m: any) => void) {
  const cb = useRef(onMessage);
  cb.current = onMessage;
  useEffect(() => {
    const s = getSocket();
    const off = s.on((m) => cb.current(m));
    s.subscribeGlobal();
    return off;
  }, []);
}

/** Subscribe to a channel for LIVE events only (no history replay). The events
 *  reach every socket listener (e.g. the shell's agent-state header); nothing is
 *  stored here. Additive helper for screens that only need the live state. */
export function useChannelLive(channel: string | null) {
  useEffect(() => {
    if (!channel) return;
    const s = getSocket();
    s.subscribeJob(channel, Number.MAX_SAFE_INTEGER);
    return () => s.unsubscribeJob(channel);
  }, [channel]);
}

// ---- iMessage (docs/IMESSAGE.md §4) -------------------------------------------

export type IMessageEventKind = "inbound" | "drafted" | "pending" | "sent" | "failed" | "denied" | "cancelled";
export interface IMessageEvent {
  kind: IMessageEventKind;
  logId: string;
  handle: string;
}
const IMESSAGE_EVENT_KINDS: IMessageEventKind[] = ["inbound", "drafted", "pending", "sent", "failed", "denied", "cancelled"];

/** Validate the `data` of a global `{kind:"imessage"}` event. */
export function unwrapIMessageEvent(data: unknown): IMessageEvent | undefined {
  if (!data || typeof data !== "object") return undefined;
  const d = data as Partial<IMessageEvent>;
  if (typeof d.kind !== "string" || !IMESSAGE_EVENT_KINDS.includes(d.kind as IMessageEventKind)) return undefined;
  if (typeof d.logId !== "string") return undefined;
  return { kind: d.kind as IMessageEventKind, logId: d.logId, handle: typeof d.handle === "string" ? d.handle : "" };
}

/** Live iMessage events (global kind "imessage") and approval events, which the
 *  MESSAGES screen uses to refetch. The callback always sees the latest closure. */
export function useIMessageEvents(onEvent: (e: { type: "imessage"; event: IMessageEvent } | { type: "approval"; approval: Approval }) => void) {
  const cb = useRef(onEvent);
  cb.current = onEvent;
  useEffect(() => {
    const s = getSocket();
    const off = s.on((m) => {
      if (m?.type !== "global" || !m.event) return;
      if (m.event.kind === "imessage") {
        const ev = unwrapIMessageEvent(m.event.data);
        if (ev) cb.current({ type: "imessage", event: ev });
      } else if (m.event.kind === "approval") {
        const a = unwrapApproval(m.event.data);
        if (a) cb.current({ type: "approval", approval: a });
      }
    });
    s.subscribeGlobal();
    return off;
  }, []);
}
