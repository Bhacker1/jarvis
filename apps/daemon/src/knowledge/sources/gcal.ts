// Google Calendar events ±90 days (primary calendar), one document per event.
import { calendarListEvents, googleStatus } from "../../integrations/google";
import type { IngestDoc, KnowledgeSource } from "../types";

export const CAL_WINDOW_DAYS = 90;

export function renderEvent(e: { id: string; summary: string; start?: string | null; end?: string | null; location?: string | null }): IngestDoc {
  const lines = [`Event: ${e.summary}`, e.start ? `Start: ${e.start}` : null, e.end ? `End: ${e.end}` : null, e.location ? `Location: ${e.location}` : null].filter((l): l is string => l !== null);
  const startMs = e.start ? Date.parse(e.start) : NaN;
  return { sourceRef: e.id, title: `Calendar: ${e.summary}${e.start ? ` (${e.start.slice(0, 10)})` : ""}`, text: lines.join("\n"), updatedAt: Number.isFinite(startMs) ? startMs : undefined };
}

export const gcalSource: KnowledgeSource = {
  id: "gcal",
  label: "Google Calendar",
  cheap: true,
  status: () => {
    const g = googleStatus();
    if (!g.configured) return { state: "needs_setup", detail: "Google client not configured" };
    if (!g.connected) return { state: "needs_setup", detail: "Google account not connected" };
    return { state: "ready" };
  },
  async ingest(ctx) {
    const now = Date.now();
    const timeMin = new Date(now - CAL_WINDOW_DAYS * 24 * 60 * 60_000).toISOString();
    const timeMax = new Date(now + CAL_WINDOW_DAYS * 24 * 60 * 60_000).toISOString();
    const events = await calendarListEvents(250, { timeMin, timeMax });
    const keep = new Set<string>();
    for (const e of events) {
      keep.add(e.id);
      ctx.upsert(renderEvent(e));
    }
    // Events that left the window (or were deleted) are pruned on every pass.
    for (const ref of ctx.existingRefs()) if (!keep.has(ref)) ctx.remove(ref);
  },
};
