import { z } from "zod";

// Wire shapes for the Pulse proactive engine (MK2-SPEC §7, `/api/pulse/*`).

export const EventUrgency = z.enum(["low", "normal", "high"]);
export type EventUrgency = z.infer<typeof EventUrgency>;

/** A persisted bus event. Mirrors core `JarvisEvent`. */
export const JarvisEvent = z.object({
  id: z.string(),
  /** dot.namespaced, e.g. "calendar.upcoming", "system.battery_low". */
  type: z.string(),
  title: z.string(),
  data: z.record(z.unknown()).optional(),
  /** Source connector id. */
  source: z.string(),
  urgency: EventUrgency.optional(),
  /** Dedupe key; identical fingerprints within 24h are dropped. */
  fingerprint: z.string().optional(),
  at: z.number(),
  handledAt: z.number().nullable().optional(),
});
export type JarvisEvent = z.infer<typeof JarvisEvent>;

/** Known pulse decisions. `Pulse.decision` is a free string so engines can
 *  record compound outcomes ("notify+create_task"); prefer these values. */
export const PulseDecision = z.enum([
  "notify",
  "stay_quiet",
  "run_protocol",
  "create_task",
  "schedule_followup",
  "quiet_hours",
  "error",
]);
export type PulseDecision = z.infer<typeof PulseDecision>;

/** One pulse turn and what JARVIS decided. */
export const Pulse = z.object({
  id: z.string(),
  /** The events that were coalesced into this pulse. */
  events: z.array(JarvisEvent),
  decision: z.string(),
  /** Notification text, or the stay_quiet reason. */
  text: z.string().nullable(),
  /** Channel(s) notified, comma-separated, or null when silent. */
  channel: z.string().nullable(),
  model: z.string().nullable(),
  createdAt: z.number(),
});
export type Pulse = z.infer<typeof Pulse>;

export const PulseSourceStatus = z.object({
  /** "<connectorId>:<sourceId>" */
  id: z.string(),
  connectorId: z.string(),
  description: z.string(),
  running: z.boolean(),
  lastEventAt: z.number().nullable().optional(),
  error: z.string().nullable().optional(),
});
export type PulseSourceStatus = z.infer<typeof PulseSourceStatus>;

export const PulseFeed = z.object({
  pulses: z.array(Pulse),
  /** Recent events not yet attached to a pulse. */
  pendingEvents: z.array(JarvisEvent),
  quiet: z.boolean(),
  nextHeartbeatAt: z.number().nullable(),
  // --- appended by the pulse engine (MK2-API `/api/pulse/feed`) ---
  /** Recent events, handled and unhandled, newest first. */
  events: z.array(JarvisEvent).optional(),
  sources: z.array(PulseSourceStatus).optional(),
  /** Active snooze/quiet-window end (epoch ms) or null. */
  quietUntil: z.number().nullable().optional(),
});
export type PulseFeed = z.infer<typeof PulseFeed>;

/** WS `global` kinds emitted by the pulse engine. */
export const PULSE_GLOBAL_KIND = "pulse" as const;
export const EVENT_GLOBAL_KIND = "event" as const;
