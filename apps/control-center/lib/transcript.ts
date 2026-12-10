// Pure reducer: folds the AgentTurnEvent stream on WS channel `agent:<id>`
// (persisted replay + live) into the transcript the JARVIS page renders.
// No React here so it can be unit-tested with plain `bun test`.
import type { AgentTurnEvent, Approval, ApprovalStatus, JobEvent } from "@jarvis/shared";

export type ToolChipStatus = "running" | "ok" | "error";

export interface ToolChip {
  toolUseId: string;
  name: string;
  input?: unknown;
  status: ToolChipStatus;
  summary?: string;
  durationMs?: number;
  startedAt: number;
}

export type TranscriptItem =
  | { kind: "user"; id: string; text: string; at: number; pending?: boolean }
  | {
      kind: "assistant";
      id: string;
      text: string;
      at: number;
      streaming: boolean;
      tools: ToolChip[];
      /** Order-preserving list of things that happened inside the turn, in
       *  sequence (chips/approvals/debriefs interleave with the text). */
      thinking?: string;
      /** A tool ran since the last text: the next text starts a new paragraph. */
      breakNext?: boolean;
      /** Closed by settleTranscript mid-stream: the replayed final message completes it. */
      cutOff?: boolean;
      status?: "succeeded" | "failed" | "cancelled" | "refused";
      error?: string;
      usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd?: number };
    }
  | { kind: "approval"; id: string; approval: Approval; at: number }
  | { kind: "debrief"; id: string; protocolId: string; at: number }
  | { kind: "error"; id: string; message: string; at: number };

export interface TranscriptState {
  items: TranscriptItem[];
  /** True while a turn is in flight (turn_start seen without turn_end). */
  busy: boolean;
  /** Id of the assistant item currently receiving deltas, if any. */
  inFlightId: string | null;
  /** Highest seq folded so far. */
  lastSeq: number;
  /** Last completed assistant text (for voice output). */
  lastFinalText: string | null;
  /** Monotonic counter for ids of items created from events without one. */
  counter: number;
  /** How many `turn_start` events were folded (tells a new turn from a stale busy flag). */
  turns: number;
}

export const EMPTY_TRANSCRIPT: TranscriptState = {
  items: [],
  busy: false,
  inFlightId: null,
  lastSeq: 0,
  lastFinalText: null,
  counter: 0,
  turns: 0,
};

function nextId(st: TranscriptState, prefix: string): [string, TranscriptState] {
  const counter = st.counter + 1;
  return [`${prefix}-${counter}`, { ...st, counter }];
}

function findAssistant(items: TranscriptItem[], id: string | null) {
  if (!id) return -1;
  return items.findIndex((it) => it.kind === "assistant" && it.id === id);
}

/** Ensure there is an in-flight assistant bubble; create one if missing. */
function ensureInFlight(st: TranscriptState, at: number): [TranscriptState, number] {
  let idx = findAssistant(st.items, st.inFlightId);
  if (idx !== -1) return [st, idx];
  const [id, s2] = nextId(st, "a");
  const item: TranscriptItem = { kind: "assistant", id, text: "", at, streaming: true, tools: [] };
  const items = [...s2.items, item];
  return [{ ...s2, items, inFlightId: id, busy: true }, items.length - 1];
}

function updateAssistant(
  st: TranscriptState,
  idx: number,
  patch: (a: Extract<TranscriptItem, { kind: "assistant" }>) => Extract<TranscriptItem, { kind: "assistant" }>,
): TranscriptState {
  const items = st.items.slice();
  const cur = items[idx];
  if (!cur || cur.kind !== "assistant") return st;
  items[idx] = patch(cur);
  return { ...st, items };
}

/**
 * The chip a tool event belongs to: the one with its id anywhere in the current turn (the
 * items after the latest user message), else, when `runningName` is given, the oldest
 * running chip of that name. A turn can span several bubbles: an approval card or a
 * debrief closes the bubble a tool started in, and its result can arrive after.
 */
function findChip(items: TranscriptItem[], toolUseId: string, runningName?: string): [number, number] | null {
  let from = items.length;
  while (from > 0 && items[from - 1].kind !== "user") from--;
  let byName: [number, number] | null = null;
  for (let i = from; i < items.length; i++) {
    const it = items[i];
    if (it.kind !== "assistant") continue;
    for (let j = 0; j < it.tools.length; j++) {
      const t = it.tools[j];
      if (t.toolUseId === toolUseId) return [i, j];
      if (!byName && runningName !== undefined && t.name === runningName && t.status === "running") byName = [i, j];
    }
  }
  return byName;
}

/** Fold one event. `at` is the envelope timestamp; `seq` the envelope seq. */
/** A text with all whitespace removed, for comparing what was streamed with the final text. */
const squash = (t: string) => t.replace(/\s+/g, "");

export function reduceTurnEvent(
  st: TranscriptState,
  ev: AgentTurnEvent,
  meta: { seq?: number; at?: number } = {},
): TranscriptState {
  const at = meta.at ?? Date.now();
  const seq = meta.seq ?? st.lastSeq + 1;
  if (seq <= st.lastSeq && meta.seq !== undefined) return st; // already folded
  st = { ...st, lastSeq: Math.max(st.lastSeq, seq) };

  switch (ev.type) {
    case "user_message": {
      // Replace a matching optimistic pending user bubble if present.
      const pendingIdx = st.items.findIndex((it) => it.kind === "user" && it.pending && it.text === ev.text);
      const [id, s2] = nextId(st, "u");
      const item: TranscriptItem = { kind: "user", id, text: ev.text, at: ev.createdAt ?? at };
      if (pendingIdx !== -1) {
        const items = s2.items.slice();
        items[pendingIdx] = item;
        return { ...s2, items };
      }
      // A new user message closes any dangling in-flight bubble from history replay.
      let s3 = s2;
      const dangling = findAssistant(s3.items, s3.inFlightId);
      if (dangling !== -1 && !s3.busy) {
        s3 = updateAssistant(s3, dangling, (a) => ({ ...a, streaming: false }));
        s3 = { ...s3, inFlightId: null };
      }
      return { ...s3, items: [...s3.items, item] };
    }

    case "turn_start": {
      // Close any previous in-flight bubble, then open a fresh one lazily on first delta.
      let s2 = st;
      const prev = findAssistant(s2.items, s2.inFlightId);
      if (prev !== -1) s2 = updateAssistant(s2, prev, (a) => ({ ...a, streaming: false }));
      // Mark pending user bubbles as sent.
      const items = s2.items.map((it) => (it.kind === "user" && it.pending ? { ...it, pending: false } : it));
      return { ...s2, items, inFlightId: null, busy: true, turns: s2.turns + 1 };
    }

    case "text_delta": {
      const [s2, idx] = ensureInFlight(st, at);
      // Text that follows a tool call is a new paragraph, not a continuation of the
      // sentence before it ("…your calendar.You have three meetings").
      return updateAssistant(s2, idx, (a) => {
        const gap = a.breakNext && a.text && !a.text.endsWith("\n") && !ev.text.startsWith("\n") ? "\n\n" : "";
        return { ...a, text: a.text + gap + ev.text, breakNext: false };
      });
    }

    case "thinking": {
      const [s2, idx] = ensureInFlight(st, at);
      return updateAssistant(s2, idx, (a) => ({ ...a, thinking: (a.thinking ?? "") + ev.text }));
    }

    case "tool_use_start": {
      if (findChip(st.items, ev.toolUseId)) return st; // a duplicate start, possibly in an earlier bubble
      const [s2, idx] = ensureInFlight(st, at);
      return updateAssistant(s2, idx, (a) => ({
        ...a,
        breakNext: true,
        tools: [...a.tools, { toolUseId: ev.toolUseId, name: ev.name, input: ev.input, status: "running", startedAt: at }],
      }));
    }

    case "tool_result": {
      const settled = (prev?: ToolChip): ToolChip => ({
        toolUseId: prev?.toolUseId ?? ev.toolUseId,
        name: ev.name,
        status: ev.isError ? "error" : "ok",
        summary: ev.summary,
        durationMs: ev.durationMs,
        startedAt: prev?.startedAt ?? at - ev.durationMs,
        input: prev?.input,
      });
      // The chip may sit in an earlier bubble of this turn (an approval card closed the one
      // it started in): settle it there. Searching only the in-flight bubble left it running
      // forever and added a second, settled copy. Tools executed inside the Claude CLI
      // (subscription mode) report results under a daemon-side id, not the CLI's tool_use
      // id: those settle the oldest running chip by name.
      const found = findChip(st.items, ev.toolUseId, ev.name);
      if (found) {
        const [i, j] = found;
        return updateAssistant(st, i, (a) => ({ ...a, tools: a.tools.map((t, k) => (k === j ? settled(t) : t)) }));
      }
      const [s2, idx] = ensureInFlight(st, at);
      return updateAssistant(s2, idx, (a) => ({ ...a, tools: [...a.tools, settled()] }));
    }

    case "approval_required": {
      // Close text so the card renders after what was said so far; a fresh
      // bubble reopens on the next delta (same turn, new id).
      let s2 = st;
      const idx = findAssistant(s2.items, s2.inFlightId);
      if (idx !== -1 && s2.items[idx].kind === "assistant" && (s2.items[idx] as any).text) {
        s2 = updateAssistant(s2, idx, (a) => ({ ...a, streaming: false }));
        s2 = { ...s2, inFlightId: null };
      }
      const existing = s2.items.findIndex((it) => it.kind === "approval" && it.approval.id === ev.approval.id);
      if (existing !== -1) {
        const items = s2.items.slice();
        items[existing] = { kind: "approval", id: ev.approval.id, approval: ev.approval, at };
        return { ...s2, items };
      }
      return { ...s2, busy: true, items: [...s2.items, { kind: "approval", id: ev.approval.id, approval: ev.approval, at }] };
    }

    case "approval_resolved": {
      const items = st.items.map((it) =>
        it.kind === "approval" && it.approval.id === ev.approvalId
          ? { ...it, approval: { ...it.approval, status: ev.status as ApprovalStatus, resolvedAt: at } }
          : it,
      );
      return { ...st, items };
    }

    case "protocol_debrief": {
      let s2 = st;
      const idx = findAssistant(s2.items, s2.inFlightId);
      if (idx !== -1 && (s2.items[idx] as any).text) {
        s2 = updateAssistant(s2, idx, (a) => ({ ...a, streaming: false }));
        s2 = { ...s2, inFlightId: null };
      }
      if (s2.items.some((it) => it.kind === "debrief" && it.protocolId === ev.protocolId)) return s2;
      const [id, s3] = nextId(s2, "d");
      return { ...s3, items: [...s3.items, { kind: "debrief", id, protocolId: ev.protocolId, at }] };
    }

    case "usage": {
      const idx = findAssistant(st.items, st.inFlightId);
      if (idx === -1) return st;
      return updateAssistant(st, idx, (a) => ({
        ...a,
        usage: {
          inputTokens: (a.usage?.inputTokens ?? 0) + ev.inputTokens,
          outputTokens: (a.usage?.outputTokens ?? 0) + ev.outputTokens,
          cacheReadTokens: (a.usage?.cacheReadTokens ?? 0) + ev.cacheReadTokens,
          cacheWriteTokens: (a.usage?.cacheWriteTokens ?? 0) + ev.cacheWriteTokens,
          costUsd: ev.costUsd !== undefined ? (a.usage?.costUsd ?? 0) + ev.costUsd : a.usage?.costUsd,
        },
      }));
    }

    case "assistant_message": {
      // Finalises the in-flight bubble (live) or appends a historical one (replay).
      const idx = findAssistant(st.items, st.inFlightId);
      if (idx !== -1 && st.busy) {
        // The final message can be only the last round of a multi-step turn. When what
        // was streamed already ends with it, keep the streamed text: replacing it made
        // everything said before the last tool call vanish as the turn ended. Whitespace is
        // ignored in the comparison: turns recorded before text blocks were separated carry
        // a final text with its sentences run together ("…the answer.Correct, sir."), and
        // the streamed text, which has the paragraph breaks, is the one worth keeping.
        const s2 = updateAssistant(st, idx, (a) => ({
          ...a,
          text: !ev.text ? a.text : squash(a.text).endsWith(squash(ev.text)) ? a.text : ev.text,
          streaming: false,
          at: ev.createdAt ?? a.at,
        }));
        return { ...s2, inFlightId: null, lastFinalText: ev.text || (s2.items[idx] as any).text || null };
      }
      // Replay of history (not busy): if there's a streaming bubble without text
      // (e.g. tool chips only) attach; otherwise append a complete message.
      if (idx !== -1 && !(st.items[idx] as any).text) {
        const s2 = updateAssistant(st, idx, (a) => ({ ...a, text: ev.text, streaming: false, at: ev.createdAt ?? a.at }));
        return { ...s2, inFlightId: null, lastFinalText: ev.text };
      }
      // The reply to a turn whose stream was cut off arrives by replay after the bubble
      // was settled: complete that bubble instead of showing the answer twice.
      const lastIdx = st.items.length - 1;
      const lastItem = st.items[lastIdx];
      if (lastItem?.kind === "assistant" && lastItem.cutOff) {
        const s2 = updateAssistant(st, lastIdx, (a) => ({ ...a, text: ev.text || a.text, cutOff: false, at: ev.createdAt ?? a.at }));
        return { ...s2, inFlightId: null, lastFinalText: ev.text };
      }
      const [id, s2] = nextId(st, "a");
      return {
        ...s2,
        inFlightId: null,
        lastFinalText: ev.text,
        items: [...s2.items, { kind: "assistant", id, text: ev.text, at: ev.createdAt ?? at, streaming: false, tools: [] }],
      };
    }

    case "error": {
      const idx = findAssistant(st.items, st.inFlightId);
      if (idx !== -1) {
        return updateAssistant(st, idx, (a) => ({ ...a, error: ev.message }));
      }
      const [id, s2] = nextId(st, "e");
      return { ...s2, items: [...s2.items, { kind: "error", id, message: ev.message, at }] };
    }

    case "turn_end": {
      let s2 = st;
      const idx = findAssistant(s2.items, s2.inFlightId);
      if (idx !== -1) {
        s2 = updateAssistant(s2, idx, (a) => ({ ...a, streaming: false, status: ev.status }));
        if (!s2.lastFinalText) s2 = { ...s2, lastFinalText: (s2.items[idx] as any).text || null };
      } else {
        // No open bubble: the status belongs to this turn's reply — the assistant item
        // after the latest user message. An older reply never takes the pill of a turn
        // that was cancelled or failed before it said anything.
        let i = s2.items.length - 1;
        while (i >= 0 && s2.items[i].kind !== "assistant" && s2.items[i].kind !== "user") i--;
        if (i >= 0 && s2.items[i].kind === "assistant") {
          s2 = updateAssistant(s2, i, (a) => ({ ...a, streaming: false, status: a.status ?? ev.status }));
        } else if (ev.status === "cancelled" && s2.items.length > 0 && s2.items[s2.items.length - 1].kind !== "error") {
          const [id, s3] = nextId(s2, "e");
          s2 = { ...s3, items: [...s3.items, { kind: "error", id, message: "Cancelled before a reply.", at }] };
        }
      }
      // Pending user bubbles are settled either way.
      const items = s2.items.map((it) => (it.kind === "user" && it.pending ? { ...it, pending: false } : it));
      return { ...s2, items, inFlightId: null, busy: false };
    }

    default:
      return st;
  }
}

/** Fold a raw WS JobEvent (envelope) — `type`/`payload` carry the AgentTurnEvent.
 *  Tolerates both `{type, payload:{...}}` and `payload.type` shapes. */
export function reduceJobEvent(st: TranscriptState, e: JobEvent): TranscriptState {
  const payload = (e.payload ?? {}) as Record<string, unknown>;
  const type = (e.type as string) || (payload.type as string);
  if (!type) return st;
  const ev = { ...payload, type } as AgentTurnEvent;
  return reduceTurnEvent(st, ev, { seq: e.seq, at: e.at });
}

/** Fold a whole (ordered) event list into a fresh state. */
export function buildTranscript(events: JobEvent[]): TranscriptState {
  let st = EMPTY_TRANSCRIPT;
  for (const e of events) st = reduceJobEvent(st, e);
  return st;
}

/** Add an optimistic user bubble before the daemon echoes it back. */
export function addPendingUser(st: TranscriptState, text: string, at = Date.now()): TranscriptState {
  const [id, s2] = nextId(st, "u");
  return { ...s2, busy: true, items: [...s2.items, { kind: "user", id, text, at, pending: true }] };
}

/**
 * The daemon says no turn is running, but this stream never delivered `turn_end` (the
 * socket dropped mid-turn — a locked phone is enough). Close what is open and clear
 * `busy`, without touching `lastSeq`. Tool chips still "running" are dropped: their
 * outcome was never seen, and a spinner or a tick would both be a guess.
 */
export function settleTranscript(st: TranscriptState): TranscriptState {
  if (!st.busy && !st.inFlightId) return st;
  const items = st.items.map((it) => {
    if (it.kind === "assistant" && (it.streaming || it.tools.some((t) => t.status === "running"))) {
      return { ...it, streaming: false, cutOff: it.streaming || it.cutOff, tools: it.tools.filter((t) => t.status !== "running") };
    }
    if (it.kind === "user" && it.pending) return { ...it, pending: false };
    return it;
  });
  return { ...st, items, inFlightId: null, busy: false };
}

/**
 * Replies recorded before text blocks were kept apart sit in the event log with their
 * sentences run together ("…the answer.Correct, sir."). The message store repairs them
 * when read, so a reply here that differs from a stored one only in whitespace is shown
 * with the stored text.
 */
export function repairSpacing(st: TranscriptState, stored: readonly string[]): TranscriptState {
  if (!stored.length) return st;
  const bySquash = new Map(stored.map((t) => [squash(t), t]));
  let changed = false;
  const items = st.items.map((it) => {
    if (it.kind !== "assistant" || it.streaming || !it.text) return it;
    const fixed = bySquash.get(squash(it.text));
    if (!fixed || fixed === it.text) return it;
    changed = true;
    return { ...it, text: fixed };
  });
  return changed ? { ...st, items } : st;
}

/** Pending approvals currently visible in the transcript. */
export function pendingApprovals(st: TranscriptState): Approval[] {
  return st.items.flatMap((it) => (it.kind === "approval" && it.approval.status === "pending" ? [it.approval] : []));
}
