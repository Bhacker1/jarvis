// Which events may wake a pulse turn (token diet). Every event is still stored and
// shown in the Pulse feed; this only decides whether it alone justifies a model call.
//
//   - protocol.finished at low urgency (a successful run)     → recorded only
//   - protocol.failed with the same protocol + same error      → wakes at most once per 6 h
//   - channel.pairing_requested on iMessage                    → recorded only (owner pairs in Connectors)
//   - everything else                                          → wakes (debounced as before)
import type { JarvisEvent } from "@jarvis/shared";

export const FAILURE_WAKE_WINDOW_MS = 6 * 60 * 60 * 1000;
/** Persisted {failureKey → last wake epoch ms} so a restart does not reset the window. */
export const FAILURE_WAKES_SETTING = "pulse.failureWakes";

export type WakeDecision = { wake: true; failureKey?: string } | { wake: false; reason: string };

type EventLike = Pick<JarvisEvent, "type" | "urgency" | "source" | "data">;

function str(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

/** Last non-empty line of a run's output (where scripts print their error). */
function lastLine(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1]! : "";
}

/** Error text with volatile bits (timestamps, ids) neutralised so identical failures compare equal. */
export function normaliseErrorText(text: string): string {
  return text
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?/g, "<time>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/** Identity of a protocol failure: protocol id + its error text (null for other events). */
export function failureKey(e: EventLike): string | null {
  if (e.type !== "protocol.failed") return null;
  const d = (e.data ?? {}) as Record<string, unknown>;
  const protocolId = str(d.protocolId);
  if (!protocolId) return null;
  const err = [str(d.error), lastLine(str(d.output))].filter(Boolean).join(" — ");
  return `${protocolId}|${normaliseErrorText(err) || "(no error text)"}`;
}

function isIMessagePairing(e: EventLike): boolean {
  if (e.type !== "channel.pairing_requested") return false;
  const ch = str((e.data as Record<string, unknown> | undefined)?.channel) || str(e.source).replace(/^channel:/, "");
  return ch === "imessage" || ch.startsWith("imessage__");
}

/** Pure decision. `lastWakeAt(key)` = when this failure last woke a pulse (null = never). */
export function wakeDecision(e: EventLike, opts: { now: number; lastWakeAt: (key: string) => number | null }): WakeDecision {
  if (e.type === "protocol.finished" && (e.urgency ?? "low") === "low") return { wake: false, reason: "successful protocol run" };
  if (isIMessagePairing(e)) return { wake: false, reason: "iMessage pairing request (pair in Connectors → Channels)" };
  const key = failureKey(e);
  if (key) {
    const last = opts.lastWakeAt(key);
    if (last !== null && opts.now - last < FAILURE_WAKE_WINDOW_MS) return { wake: false, reason: "repeat of a failure already reviewed in the last 6 h" };
    return { wake: true, failureKey: key };
  }
  return { wake: true };
}

/** Drop entries older than the window (keeps the persisted map small). */
export function pruneFailureWakes(map: Record<string, number>, now: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(map)) if (typeof v === "number" && now - v < FAILURE_WAKE_WINDOW_MS) out[k] = v;
  return out;
}
