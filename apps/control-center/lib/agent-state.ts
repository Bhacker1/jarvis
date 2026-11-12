"use client";
// Agent state for the shell header, derived from the WS stream in lib/ws.ts:
//  - job_event on `agent:<conversationId>` channels (AgentTurnEvent payloads:
//    turn_start / tool_use_start / tool_result / approval_* / turn_end / error)
//  - global `presence` (ears: listening / capturing / thinking ...)
//  - global `approval` ({ approval } envelopes) + an initial /api/approvals seed.
// The reducer is pure (tested in lib/__tests__/agent-state.test.ts).
import { useEffect, useReducer, useState } from "react";
import type { Approval } from "@jarvis/shared";
import { api } from "./api";
import { unwrapApproval, useSocketMessages } from "./ws";

export type AgentPhase = "idle" | "listening" | "thinking" | "acting" | "waiting";

type Turn = { lastAt: number; tools: Record<string, string> /* toolUseId → name */ };

export interface AgentState {
  /** In-flight turns by channel. */
  turns: Record<string, Turn>;
  /** Pending approvals by id. */
  pending: Record<string, Approval>;
  /** Presence (ears) state from the `presence` global, or null. */
  presence: string | null;
  presenceAt: number;
  /** Current derived label and when it last changed (for elapsed time). */
  label: string;
  since: number;
}

export const INITIAL_AGENT_STATE: AgentState = {
  turns: {},
  pending: {},
  presence: null,
  presenceAt: 0,
  label: "IDLE",
  since: 0,
};

/** A turn with no events for this long is treated as gone (missed turn_end). */
export const STALE_TURN_MS = 10 * 60_000;

export interface DerivedAgentState {
  phase: AgentPhase;
  /** Tool currently running (ACTING), if any. */
  tool: string | null;
  pendingCount: number;
  /** Header text: IDLE / LISTENING / THINKING / ACTING:<tool> / WAITING FOR APPROVAL (n). */
  label: string;
}

export function deriveAgentState(s: Pick<AgentState, "turns" | "pending" | "presence">, now = Date.now()): DerivedAgentState {
  const pendingCount = Object.values(s.pending).filter((a) => a.status === "pending" && (!a.expiresAt || a.expiresAt > now)).length;
  const live = Object.values(s.turns).filter((t) => now - t.lastAt < STALE_TURN_MS);
  const running = live.flatMap((t) => Object.values(t.tools));
  if (pendingCount > 0) return { phase: "waiting", tool: running[0] ?? null, pendingCount, label: `WAITING FOR APPROVAL (${pendingCount})` };
  if (running.length) return { phase: "acting", tool: running[running.length - 1], pendingCount, label: `ACTING:${running[running.length - 1]}` };
  const p = s.presence;
  if (live.length || p === "thinking") return { phase: "thinking", tool: null, pendingCount, label: "THINKING" };
  if (p === "listening" || p === "capturing") return { phase: "listening", tool: null, pendingCount, label: "LISTENING" };
  return { phase: "idle", tool: null, pendingCount, label: "IDLE" };
}

export type AgentAction =
  | { kind: "message"; msg: any; now: number }
  | { kind: "seed"; pending: Approval[]; now: number }
  | { kind: "tick"; now: number };

function withLabel(next: AgentState, now: number): AgentState {
  const label = deriveAgentState(next, now).label;
  return label === next.label ? next : { ...next, label, since: now };
}

function turnEvent(s: AgentState, channel: string, type: string, p: Record<string, any>, at: number): AgentState {
  const turns = { ...s.turns };
  const cur = turns[channel];
  switch (type) {
    case "turn_start":
      turns[channel] = { lastAt: at, tools: {} };
      return { ...s, turns };
    case "thinking":
    case "text_delta":
    case "usage":
      if (!cur) turns[channel] = { lastAt: at, tools: {} };
      else turns[channel] = { ...cur, lastAt: at };
      return { ...s, turns };
    case "tool_use_start": {
      const base = cur ?? { lastAt: at, tools: {} };
      turns[channel] = { lastAt: at, tools: { ...base.tools, [String(p.toolUseId ?? p.name)]: String(p.name ?? "tool") } };
      return { ...s, turns };
    }
    case "tool_result": {
      if (!cur) return s;
      const tools = { ...cur.tools };
      delete tools[String(p.toolUseId ?? p.name)];
      turns[channel] = { lastAt: at, tools };
      return { ...s, turns };
    }
    case "approval_required": {
      const a = p.approval as Approval | undefined;
      if (!a?.id) return s;
      return { ...s, pending: { ...s.pending, [a.id]: a } };
    }
    case "approval_resolved": {
      if (!p.approvalId || !s.pending[p.approvalId]) return s;
      const pending = { ...s.pending };
      delete pending[p.approvalId];
      return { ...s, pending };
    }
    case "turn_end":
    case "error":
      if (!cur) return s;
      delete turns[channel];
      return { ...s, turns };
    default:
      return s;
  }
}

export function reduceAgentState(s: AgentState, action: AgentAction): AgentState {
  const now = action.now;
  if (action.kind === "tick") return withLabel(s, now);
  if (action.kind === "seed") {
    const pending: Record<string, Approval> = {};
    for (const a of action.pending) if (a.status === "pending") pending[a.id] = a;
    return withLabel({ ...s, pending }, now);
  }
  const m = action.msg;
  if (!m || typeof m !== "object") return s;
  if (m.type === "job_event" && m.event && typeof m.event.jobId === "string" && m.event.jobId.startsWith("agent:")) {
    const e = m.event;
    const payload = (e.payload ?? {}) as Record<string, any>;
    const type = (e.type as string) || (payload.type as string);
    if (!type) return s;
    // Replayed history (reconnect / page subscribe) must not resurrect old turns.
    const at = typeof e.at === "number" ? e.at : now;
    if (now - at > STALE_TURN_MS && type !== "approval_resolved") return s;
    return withLabel(turnEvent(s, e.jobId, type, payload, at), now);
  }
  if (m.type === "global" && m.event) {
    const { kind, data } = m.event as { kind: string; data: any };
    if (kind === "approval") {
      const a = unwrapApproval(data);
      if (!a) return s;
      const pending = { ...s.pending };
      if (a.status === "pending") pending[a.id] = a;
      else delete pending[a.id];
      return withLabel({ ...s, pending }, now);
    }
    if (kind === "presence" && data && typeof data.state === "string") {
      return withLabel({ ...s, presence: data.state, presenceAt: now }, now);
    }
  }
  return s;
}

/** Live agent state for the shell. Seeds pending approvals from /api/approvals,
 *  re-seeds every 30s (expiries) and ticks once a second for elapsed time. */
export function useAgentState() {
  const [state, dispatch] = useReducer(reduceAgentState, INITIAL_AGENT_STATE, (s) => ({ ...s, since: Date.now() }));
  const [now, setNow] = useState(() => Date.now());

  useSocketMessages((msg) => dispatch({ kind: "message", msg, now: Date.now() }));

  useEffect(() => {
    let alive = true;
    const seed = () =>
      api
        .approvals()
        .then((r) => alive && dispatch({ kind: "seed", pending: r.pending ?? [], now: Date.now() }))
        .catch(() => {});
    seed();
    const id = setInterval(seed, 30_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  useEffect(() => {
    const id = setInterval(() => {
      const t = Date.now();
      setNow(t);
      dispatch({ kind: "tick", now: t });
    }, 1000);
    return () => clearInterval(id);
  }, []);

  const derived = deriveAgentState(state, now);
  const pending = Object.values(state.pending)
    .filter((a) => a.status === "pending")
    .sort((a, b) => a.createdAt - b.createdAt);
  return { ...derived, pending, since: state.since, elapsedMs: Math.max(0, now - state.since) };
}
