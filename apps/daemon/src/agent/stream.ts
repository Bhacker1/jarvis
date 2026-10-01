// Per-conversation WS stream bookkeeping (MK2-API `/api/agent` → WS channel
// `agent:<conversationId>`, job_event envelope).
//
//   SeqCounter      monotonic per-conversation seq, seeded from what is already
//                   persisted so a daemon restart never re-issues a seq.
//   toReplayEvent   persisted message → `user_message` / `assistant_message`
//                   event (payload {text, createdAt}) for reconnect replay.
//
// Only the persisted-message events are stored (in Mark I's job_events table
// under jobId `agent:<id>`), so `subscribe {jobId, after}` replays the final
// messages and never the text deltas.
import type { AgentMessage, AgentTurnEvent, JobEvent } from "@jarvis/shared";
import { agentChannel } from "@jarvis/shared";
import type { TurnEvent } from "@jarvis/core";

/** Event types that survive a reconnect (everything else is live-only). */
export const PERSISTED_EVENT_TYPES: ReadonlySet<string> = new Set(["user_message", "assistant_message"]);

export class SeqCounter {
  private readonly counters = new Map<string, number>();

  constructor(private readonly seed: (key: string) => number = () => 0) {}

  /** The last seq handed out for `key` (0 when none yet). */
  current(key: string): number {
    let cur = this.counters.get(key);
    if (cur === undefined) {
      cur = Math.max(0, Number(this.safeSeed(key)) || 0);
      this.counters.set(key, cur);
    }
    return cur;
  }

  /** Next monotonic seq for `key`. */
  next(key: string): number {
    const n = this.current(key) + 1;
    this.counters.set(key, n);
    return n;
  }

  /** Forget a key (conversation deleted). */
  reset(key: string): void {
    this.counters.delete(key);
  }

  private safeSeed(key: string): number {
    try {
      return this.seed(key);
    } catch {
      return 0;
    }
  }
}

/** Build the job_event envelope for a live turn event. */
export function toJobEvent(conversationId: string, seq: number, event: TurnEvent | AgentTurnEvent, at = Date.now()): JobEvent {
  return {
    seq,
    jobId: agentChannel(conversationId),
    // The agent stream reuses the job_event envelope with AgentTurnEvent types (MK2-API).
    type: event.type as JobEvent["type"],
    payload: event,
    at,
  };
}

/** A persisted message rendered as the replay event the API doc describes. */
export function toReplayEvent(message: Pick<AgentMessage, "role" | "text" | "createdAt">): AgentTurnEvent | null {
  const text = (message.text ?? "").trim();
  if (!text) return null; // tool_result-only user messages carry no human text
  if (message.role === "user") return { type: "user_message", text, createdAt: message.createdAt };
  return { type: "assistant_message", text, createdAt: message.createdAt };
}

/**
 * Turn a chronological list of persisted messages into replay job_events,
 * numbering them from `startSeq + 1`. Messages without visible text are skipped.
 */
export function replayFromMessages(
  conversationId: string,
  messages: readonly Pick<AgentMessage, "role" | "text" | "createdAt">[],
  startSeq = 0,
): JobEvent[] {
  const out: JobEvent[] = [];
  let seq = startSeq;
  for (const m of messages) {
    const ev = toReplayEvent(m);
    if (!ev) continue;
    seq += 1;
    out.push(toJobEvent(conversationId, seq, ev, m.createdAt));
  }
  return out;
}
