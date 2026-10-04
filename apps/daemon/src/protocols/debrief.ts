// Shared "a draft protocol exists" announcement: bus event + WS global +
// agent turn event, used by propose_protocol and by the capability library's
// install flow so both surface the same Debrief card.
import type { Protocol } from "@jarvis/shared";
import { bus } from "../core/bus";
import { hostLog } from "../core/host";
import { hub } from "../server/ws";
import * as agentMod from "../agent";

export function announceDraft(protocol: Protocol, touches: string[], riskSummary: string, conversationId?: string): void {
  bus.emit("protocol_debrief", { protocolId: protocol.id, conversationId });
  try {
    hub.global("protocol_debrief", { protocol, touches, riskSummary, conversationId: conversationId ?? null });
  } catch (e) {
    hostLog("protocols", "warn", "debrief broadcast failed", { error: e });
  }
  if (conversationId) {
    try {
      const publish = (agentMod as Record<string, unknown>).publishTurnEvent as ((cid: string, ev: { type: "protocol_debrief"; protocolId: string }) => void) | undefined;
      publish?.(conversationId, { type: "protocol_debrief", protocolId: protocol.id });
    } catch (e) {
      hostLog("protocols", "warn", "could not publish protocol_debrief turn event", { error: e });
    }
  }
}
