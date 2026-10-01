// In-process hook bus between daemon modules (NOT the Pulse event bus — that is
// host.emitEvent → events table → pulse engine). Keep payloads small and typed.
import type { Approval, JarvisEvent, ToolCallRecord, StoredMessage } from "@jarvis/core";

export interface InternalEvents {
  /** An agent turn finished (any channel). Memory extraction listens here. */
  turn_completed: {
    conversationId: string;
    turnId: string;
    channel: string;
    status: "succeeded" | "failed" | "cancelled" | "refused";
    userText: string;
    assistantText: string;
    isPulse: boolean;
  };
  approval_changed: { approval: Approval };
  tool_called: { record: ToolCallRecord };
  event_emitted: { event: JarvisEvent };
  pulse_decided: { pulseId: string; decision: string; text?: string; channel?: string };
  protocol_run: { protocolId: string; runId: string; status: string; error?: string | null };
  protocol_debrief: { protocolId: string; conversationId?: string };
  channel_pairing: { channel: string; code?: string; target: string; status: "pending" | "confirmed" | "revoked" };
  connector_status: { connectorId: string; state: string; detail?: string };
  messages_persisted: { conversationId: string; messages: StoredMessage[] };
}

type Handler<K extends keyof InternalEvents> = (payload: InternalEvents[K]) => void | Promise<void>;

class InternalBus {
  private handlers = new Map<keyof InternalEvents, Set<Handler<any>>>();
  on<K extends keyof InternalEvents>(type: K, fn: Handler<K>): () => void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(fn);
    return () => this.handlers.get(type)?.delete(fn);
  }
  emit<K extends keyof InternalEvents>(type: K, payload: InternalEvents[K]): void {
    for (const fn of this.handlers.get(type) ?? []) {
      try {
        const r = fn(payload);
        if (r && typeof (r as Promise<void>).catch === "function") (r as Promise<void>).catch(() => {});
      } catch {
        /* a listener must never break the emitter */
      }
    }
  }
}

export const bus = new InternalBus();
