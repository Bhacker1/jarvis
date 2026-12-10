import { z } from "zod";
import { EventUrgency } from "./pulse";

// Wire shapes for outbound calls (docs/MK2-API.md "Calls"). The free `pwa`
// backend rings the installed Control Center PWA (web push + WS global `call`);
// `bland` places a real phone call through Bland.ai (a hosted voice agent speaks
// the alert); `twilio` is reserved for a self-hosted phone backend.

export const CallBackend = z.enum(["pwa", "twilio", "bland"]);
export type CallBackend = z.infer<typeof CallBackend>;

export const CallStatus = z.enum(["queued", "ringing", "in-progress", "completed", "failed", "no-answer", "busy", "declined", "answered"]);
export type CallStatus = z.infer<typeof CallStatus>;

/** Statuses after which a call never changes again. */
export const CALL_TERMINAL_STATUSES: ReadonlySet<CallStatus> = new Set<CallStatus>(["completed", "failed", "no-answer", "busy", "declined"]);

export const CallTranscriptEntry = z.object({
  role: z.enum(["assistant", "user"]),
  text: z.string(),
  at: z.number(),
});
export type CallTranscriptEntry = z.infer<typeof CallTranscriptEntry>;

export const CallRecord = z.object({
  id: z.string(),
  backend: CallBackend,
  /** Dialled E.164 number for twilio/bland; null for the PWA backend. */
  to: z.string().nullable(),
  /** The backend's own call id (Bland `call_id`); null for the PWA backend. */
  providerCallId: z.string().nullable(),
  status: CallStatus,
  /** What JARVIS says when the call is answered. */
  message: z.string(),
  urgency: EventUrgency,
  /** Whether the owner can talk back (mic → /say) after the opening line. */
  interactive: z.boolean(),
  startedAt: z.number(),
  answeredAt: z.number().nullable(),
  endedAt: z.number().nullable(),
  durationSec: z.number().nullable(),
  transcript: z.array(CallTranscriptEntry),
  /** Post-call summary of what was said (Bland); null when there is none. */
  summary: z.string().nullable(),
  error: z.string().nullable(),
});
export type CallRecord = z.infer<typeof CallRecord>;

/** POST /api/calls body. */
export const PlaceCallRequest = z.object({
  message: z.string().trim().min(1).max(2000),
  urgency: EventUrgency.optional(),
  interactive: z.boolean().optional(),
  backend: CallBackend.optional(),
});
export type PlaceCallRequest = z.infer<typeof PlaceCallRequest>;

/** POST /api/calls/:id/say body. */
export const CallSayRequest = z.object({ text: z.string().trim().min(1).max(4000) });
export type CallSayRequest = z.infer<typeof CallSayRequest>;

/** POST /api/calls/:id/hangup body (optional). */
export const CallHangupRequest = z.object({ reason: z.string().trim().max(200).optional() });
export type CallHangupRequest = z.infer<typeof CallHangupRequest>;

/** WS global event kind carrying a CallRecord on every status transition. */
export const CALL_GLOBAL_KIND = "call";
/** Pulse-feed event emitted when quiet hours suppress a call. */
export const CALL_SUPPRESSED_EVENT_TYPE = "call.suppressed";
/** Conversation id prefix for the live voice loop of one call. */
export const CALL_CONVERSATION_PREFIX = "call:";
