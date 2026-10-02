// `calls` connector (category comms): the `call_user` tool the agent and Pulse
// use to ring the owner. Registered from connectors/index.ts as a sibling module.
import { z } from "zod/v4";
import type { Connector, ConnectorStatus, Tool } from "@jarvis/core";
import { defineTool, errorResult, jsonResult } from "../connectors/host/_util";
import * as repo from "../db/repo";
import { readCallsSettings } from "../server/routes/settings";

const SETUP_DETAIL = "Install the Control Center as a PWA on your phone, allow notifications, then enable calls in Settings → Calls.";

/** Shared by the connector and the "call" channel: enabled + at least one push subscription. */
export function callsReadiness(): ConnectorStatus {
  let enabled = false;
  try {
    enabled = !!readCallsSettings().enabled;
  } catch {
    enabled = false;
  }
  let subs = 0;
  try {
    subs = repo.listPushSubscriptions().length;
  } catch (e) {
    return { state: "error", detail: `push subscriptions unreadable: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!enabled && subs <= 0) return { state: "needs_setup", detail: `Calls are disabled and no device is subscribed. ${SETUP_DETAIL}`, missing: ["calls.enabled", "push"] };
  if (!enabled) return { state: "needs_setup", detail: "Calls are disabled — turn them on in Settings → Calls.", missing: ["calls.enabled"] };
  if (subs <= 0) return { state: "needs_setup", detail: `No device is subscribed to notifications. ${SETUP_DETAIL}`, missing: ["push"] };
  return { state: "ready", detail: `PWA backend; ${subs} device${subs === 1 ? "" : "s"} can be rung.` };
}

const callUserTool: Tool = defineTool({
  name: "call_user",
  description:
    "Ring the user on their phone (JARVIS calling via the installed PWA) and speak `message` when they answer; with interactive=true they can talk back and you continue the conversation by voice. Use only for things that genuinely need the user's attention now — otherwise notify. Respects quiet hours unless urgency is high and calls.allowDuringQuiet is on. Returns {callId, status} or an error explaining why the call was not placed.",
  inputSchema: z.object({
    message: z.string().min(1).max(2000).describe("What JARVIS says when the call is answered — one or two spoken sentences."),
    urgency: z.enum(["low", "normal", "high"]).optional().describe("high may ring during quiet hours when allowed."),
    interactive: z.boolean().optional().describe("Let the user talk back after the opening line (default true)."),
  }),
  risk: "send",
  async run(ctx, input) {
    const { placeCall } = await import("./index");
    const source = ctx.actor.kind === "pulse" ? "pulse" : ctx.actor.kind === "protocol" ? "protocol" : "agent";
    const r = await placeCall({ message: input.message, urgency: input.urgency, interactive: input.interactive, source });
    if (!r.ok) return errorResult(`Call not placed: ${r.reason}.`, r.reason);
    return jsonResult({ callId: r.call.id, status: r.call.status, backend: r.call.backend }, "Calling the user…");
  },
});

export const callsConnector: Connector = {
  id: "calls",
  name: "Calls",
  category: "comms",
  description: "Ring the owner through the installed Control Center PWA (web push + live voice loop). Twilio phone calls are reserved for later.",
  icon: "phone-call",
  requirements: [],
  status() {
    return callsReadiness();
  },
  tools() {
    return [callUserTool];
  },
  async selfTest() {
    const t0 = Date.now();
    const s = callsReadiness();
    return { ok: s.state === "ready", detail: s.detail ?? s.state, durationMs: Date.now() - t0 };
  },
  guidance:
    "Calls: call_user rings the user's phone and speaks your message; it is interruptive, so prefer notify for anything that can wait. During quiet hours only urgency=high can ring, and only when the user allowed it. On a live call keep replies to one or two spoken sentences and end with [HANGUP] when the user says goodbye.",
};
