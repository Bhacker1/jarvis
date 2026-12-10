// `calls` connector (category comms): the `call_user` tool the agent and Pulse
// use to ring the owner, and `get_call` to read a call's outcome. Registered
// from connectors/index.ts as a sibling module.
import { z } from "zod/v4";
import type { Connector, ConnectorStatus, Tool } from "@jarvis/core";
import type { CallRecord } from "@jarvis/shared";
import { defineTool, errorResult, jsonResult } from "../connectors/host/_util";
import { getSecretSafe } from "../core/host";
import * as repo from "../db/repo";
import { readCallsSettings, type CallsSettings } from "../server/routes/settings";
import { BLAND_SECRET_KEY } from "./bland";

const SETUP_DETAIL = "Install the Control Center as a PWA on your phone, allow notifications, then enable calls in Settings → Calls.";
const DISABLED_DETAIL = "Calls are disabled — turn them on in Settings → Calls.";

/** "+18605108692" → "+1 860-510-8692"; any other E.164 number as-is. */
function displayPhone(e164: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return m ? `+1 ${m[1]}-${m[2]}-${m[3]}` : e164;
}

/**
 * Shared by the connector and the "call" channel. Bland backend (setting "bland",
 * or "auto" with the bland.apiKey secret): enabled + key. PWA: enabled + at
 * least one push subscription.
 */
export function callsReadiness(): ConnectorStatus {
  let s: CallsSettings | null = null;
  try {
    s = readCallsSettings();
  } catch {
    s = null;
  }
  const enabled = !!s?.enabled;
  const hasBlandKey = !!getSecretSafe(BLAND_SECRET_KEY);
  if (s?.backend === "bland" && !hasBlandKey) {
    return { state: "needs_setup", detail: "Bland backend not configured — the bland.apiKey secret is missing.", missing: [BLAND_SECRET_KEY] };
  }
  if (s && (s.backend === "bland" || (s.backend === "auto" && hasBlandKey))) {
    if (!enabled) return { state: "needs_setup", detail: DISABLED_DETAIL, missing: ["calls.enabled"] };
    const from = s.bland.from ? `from ${displayPhone(s.bland.from)}` : "from Bland pool";
    return { state: "ready", detail: `ready — Bland backend; calls ${displayPhone(s.ownerPhone)} ${from}` };
  }
  let subs = 0;
  try {
    subs = repo.listPushSubscriptions().length;
  } catch (e) {
    return { state: "error", detail: `push subscriptions unreadable: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!enabled && subs <= 0) return { state: "needs_setup", detail: `Calls are disabled and no device is subscribed. ${SETUP_DETAIL}`, missing: ["calls.enabled", "push"] };
  if (!enabled) return { state: "needs_setup", detail: DISABLED_DETAIL, missing: ["calls.enabled"] };
  if (subs <= 0) return { state: "needs_setup", detail: `No device is subscribed to notifications. ${SETUP_DETAIL}`, missing: ["push"] };
  return { state: "ready", detail: `PWA backend; ${subs} device${subs === 1 ? "" : "s"} can be rung.` };
}

const callUserTool: Tool = defineTool({
  name: "call_user",
  description:
    "Ring the user. When the Bland backend is active this calls their real mobile phone through Bland.ai: a voice agent speaks `message` as JARVIS and can answer brief follow-ups from the message only. Otherwise it rings the installed PWA and speaks `message` when they answer; with interactive=true they can talk back and you continue the conversation by voice. Phone calls cost money and are rate-limited: use only for things that genuinely need the user's attention now — otherwise notify. Respects quiet hours unless urgency is high and calls.allowDuringQuiet is on. During the user's no-call hours (calls.holdWindows) the call is held and sent as a notification unless urgency is high and breakThrough gives a genuine reason. Returns {callId, status, backend, note?} (note = the call went out another way, e.g. a PWA fallback) or an error explaining why the call was not placed; use get_call with the callId to read the outcome.",
  inputSchema: z.object({
    message: z.string().min(1).max(2000).describe("What JARVIS says when the call is answered — one or two spoken sentences, complete enough to answer follow-ups from."),
    urgency: z.enum(["low", "normal", "high"]).optional().describe("high may ring during quiet hours when allowed."),
    interactive: z.boolean().optional().describe("Let the user talk back after the opening line (default true)."),
    breakThrough: z.string().max(500).optional().describe("Only to ring during the user's no-call hours (weekday school hours): a one-line reason why this cannot wait. Requires urgency high. The bar: more important than interrupting a class — time-critical within about the next hour or two (e.g. a college deadline due within the hour), real consequences if missed, AND the user has not responded to notifications or texts about it. Routine news, reminders, social messages and anything that can wait until 2pm never qualify; notify instead."),
  }),
  risk: "send",
  async run(ctx, input) {
    const { placeCall } = await import("./index");
    const source = ctx.actor.kind === "pulse" ? "pulse" : ctx.actor.kind === "protocol" ? "protocol" : "agent";
    const r = await placeCall({ message: input.message, urgency: input.urgency, interactive: input.interactive, source, breakThrough: input.breakThrough });
    if (!r.ok) return errorResult(`Call not placed: ${r.reason}.`, r.reason);
    if (r.note) return jsonResult({ callId: r.call.id, status: r.call.status, backend: r.call.backend, note: r.note }, `Calling the user… (${r.note})`);
    return jsonResult({ callId: r.call.id, status: r.call.status, backend: r.call.backend }, "Calling the user… (use get_call with the callId to read the outcome)");
  },
});

const getCallTool: Tool = defineTool({
  name: "get_call",
  description:
    "Read the status, duration, summary and transcript of a call placed with call_user — e.g. to learn whether the user picked up and what they said. A Bland phone call's transcript and summary appear a few seconds after it ends.",
  inputSchema: z.object({
    callId: z.string().trim().min(1).max(100).optional().describe("The callId returned by call_user; omitted → the most recent call."),
  }),
  risk: "read",
  async run(_ctx, input) {
    const calls = await import("./index");
    let call: CallRecord | undefined;
    if (input.callId) {
      try {
        call = calls.getCall(input.callId);
      } catch (e) {
        if (!(e instanceof calls.CallError)) throw e;
      }
    } else {
      call = calls.listCalls(1)[0];
    }
    if (!call) return errorResult(input.callId ? `Unknown call "${input.callId}".` : "No calls yet.");
    const duration = call.durationSec !== null ? `, ${call.durationSec} s` : "";
    return jsonResult(
      {
        callId: call.id,
        backend: call.backend,
        status: call.status,
        to: call.to,
        startedAt: call.startedAt,
        answeredAt: call.answeredAt,
        endedAt: call.endedAt,
        durationSec: call.durationSec,
        summary: call.summary,
        transcript: call.transcript.map((t) => ({ role: t.role, text: t.text })),
        error: call.error,
      },
      `call ${call.id.slice(0, 8)} — ${call.status}${duration}`,
    );
  },
});

export const callsConnector: Connector = {
  id: "calls",
  name: "Calls",
  category: "comms",
  description: "Ring the owner: a real phone call through Bland.ai when that backend is set up, otherwise the installed Control Center PWA (web push + live voice loop).",
  icon: "phone-call",
  requirements: [],
  status() {
    return callsReadiness();
  },
  tools() {
    return [callUserTool, getCallTool];
  },
  async selfTest() {
    const t0 = Date.now();
    const s = callsReadiness();
    return { ok: s.state === "ready", detail: s.detail ?? s.state, durationMs: Date.now() - t0 };
  },
  guidance:
    "Calls: call_user rings the user's phone and speaks your message; it is interruptive (and a Bland phone call costs money and is rate-limited), so prefer notify for anything that can wait; get_call reads how a call went (status, summary, transcript). During quiet hours only urgency=high can ring, and only when the user allowed it. On a live PWA call keep replies to one or two spoken sentences and end with [HANGUP] when the user says goodbye.",
};
