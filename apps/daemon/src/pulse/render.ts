// Pure helpers for the pulse turn: render events for the model, derive the
// stored decision from what the turn actually did, build the hard-rule guidance.
import type { JarvisEvent, Pulse } from "@jarvis/shared";
import type { QuietStatus } from "./quiet";
import { formatHHMM, localParts } from "./quiet";

export const MAX_EVENT_DATA_CHARS = 600;
export const MAX_RENDERED_EVENTS = 40;

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function safeJson(v: unknown): string {
  try {
    const s = JSON.stringify(v);
    return s ?? "null";
  } catch {
    return "[unserialisable]";
  }
}

export function formatClock(ms: number, timezone?: string | null): string {
  const p = localParts(ms, timezone);
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

function relative(ms: number, now: number): string {
  const diff = Math.max(0, now - ms);
  const min = Math.round(diff / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

export interface RenderOptions {
  now?: number;
  timezone?: string | null;
  /** Clip each event's data JSON to this many chars. */
  maxDataChars?: number;
}

/** Render a batch of events as the pulse turn's user message body. */
export function renderEvents(events: readonly JarvisEvent[], opts: RenderOptions = {}): string {
  const now = opts.now ?? Date.now();
  const maxData = opts.maxDataChars ?? MAX_EVENT_DATA_CHARS;
  if (events.length === 0) return "No new events.";
  const shown = events.slice(0, MAX_RENDERED_EVENTS);
  const lines: string[] = [`## Events (${events.length})`];
  shown.forEach((e, i) => {
    const urgency = e.urgency ?? "normal";
    const when = `${formatClock(e.at, opts.timezone)}, ${relative(e.at, now)}`;
    lines.push(`${i + 1}. [${urgency}] ${e.type} — ${clip(e.title, 200)}  (source: ${e.source}; ${when})`);
    if (e.data && Object.keys(e.data).length > 0) {
      lines.push(`   data: ${clip(safeJson(e.data), maxData)}`);
    }
  });
  if (events.length > shown.length) lines.push(`…and ${events.length - shown.length} more (older) events omitted.`);
  return lines.join("\n");
}

export function isHeartbeatOnly(events: readonly JarvisEvent[]): boolean {
  return events.length > 0 && events.every((e) => e.type === "pulse.heartbeat");
}

export function hasBriefing(events: readonly JarvisEvent[]): boolean {
  return events.some((e) => e.type === "briefing.due");
}

// ---------------------------------------------------------------------------
// decision derivation
// ---------------------------------------------------------------------------

export interface PulseFlags {
  /** notify() ran and reached at least one channel. */
  notified: boolean;
  /** notify() ran but quiet hours downgraded it to feed-only. */
  suppressed: boolean;
  notifyText: string | null;
  /** Channels that actually received the notification. */
  channels: string[];
  stayQuietReason: string | null;
  /** Names of non-pulse write tools that ran successfully (create_task, run_protocol, …). */
  acted: string[];
  followups: number;
  errored: boolean;
  errorMessage: string | null;
}

export function emptyFlags(): PulseFlags {
  return {
    notified: false,
    suppressed: false,
    notifyText: null,
    channels: [],
    stayQuietReason: null,
    acted: [],
    followups: 0,
    errored: false,
    errorMessage: null,
  };
}

/**
 * Stored `pulses.decision`. "notify" must stay the prefix of every notifying
 * outcome because `lastNotifyingPulse()` matches `LIKE 'notify%'`.
 */
export function deriveDecision(flags: PulseFlags): string {
  if (flags.errored && !flags.notified && !flags.suppressed) return "error";
  const extras = [...flags.acted];
  if (flags.followups > 0) extras.push("schedule_followup");
  if (flags.notified) return extras.length ? `notify+${uniq(extras).join("+")}` : "notify";
  if (flags.suppressed) return extras.length ? `quiet_hours+${uniq(extras).join("+")}` : "quiet_hours";
  if (extras.length) return `acted:${uniq(extras).join("+")}`;
  return "stay_quiet";
}

function uniq<T>(xs: T[]): T[] {
  return Array.from(new Set(xs));
}

/** The human-facing `pulses.text` for a decision. */
export function deriveText(flags: PulseFlags, assistantText: string | null | undefined): string | null {
  if (flags.notified || flags.suppressed) return flags.notifyText;
  if (flags.errored && flags.errorMessage) return flags.errorMessage;
  if (flags.stayQuietReason) return flags.stayQuietReason;
  const t = (assistantText ?? "").trim();
  return t ? clip(t, 1000) : null;
}

// ---------------------------------------------------------------------------
// guidance (hard rules for a pulse turn)
// ---------------------------------------------------------------------------

export interface GuidanceInput {
  quiet: QuietStatus;
  lastNotifying: Pulse | null;
  /** Fingerprints notified in the last 24h. */
  notifiedFingerprints: readonly string[];
  heartbeatOnly: boolean;
  briefing: boolean;
  now?: number;
  timezone?: string | null;
  channels: readonly string[];
}

export function buildGuidance(g: GuidanceInput): string {
  const now = g.now ?? Date.now();
  const lines: string[] = [];
  lines.push(
    "PULSE TURN. You are JARVIS's proactive engine, reviewing events that arrived while the user was busy. You are NOT in conversation with the user: your prose is never shown to them. Only the `notify` tool reaches them.",
  );
  lines.push("Hard rules:");
  if (g.quiet.quiet) {
    const until = g.quiet.until ? ` until about ${formatClock(g.quiet.until, g.timezone)}` : "";
    lines.push(
      `1. QUIET HOURS ARE ACTIVE${until} (${g.quiet.reason === "snooze" ? "the user asked for quiet" : `window ${g.quiet.window.start}–${g.quiet.window.end}`}). Only urgency "high" notifications are delivered; anything lower is held in the feed. Use "high" only for genuinely time-critical matters.`,
    );
  } else if (g.quiet.window.enabled) {
    lines.push(`1. Quiet hours are not active now (window ${g.quiet.window.start}–${g.quiet.window.end}).`);
  } else {
    lines.push("1. Quiet hours are disabled.");
  }
  if (g.lastNotifying) {
    const ago = Math.max(0, Math.round((now - g.lastNotifying.createdAt) / 60_000));
    lines.push(
      `2. Do not repeat yourself. The last notification was ${ago} min ago: "${clip(g.lastNotifying.text ?? "", 400)}". Do not re-send it or anything it already covered.`,
    );
  } else {
    lines.push("2. Do not repeat yourself. (Nothing has been notified recently.)");
  }
  if (g.notifiedFingerprints.length) {
    lines.push(
      `   Already notified in the last 24h (event fingerprints): ${g.notifiedFingerprints
        .slice(0, 40)
        .map((f) => clip(f, 80))
        .join("; ")}.`,
    );
  }
  lines.push("3. Prefer one consolidated update over several. Call `notify` at most once per pulse; combine everything worth saying into one or two plain sentences, outcome first.");
  lines.push(
    "4. A heartbeat alone is not news. If nothing merits interrupting the user, call `stay_quiet` with a one-line reason. Most pulses should end quietly; silence is the default, not a failure.",
  );
  lines.push(
    "5. You may act silently when that serves the user better than a message: read tools to check facts, `create_task`, `remember`, `run_protocol`, `schedule_followup`. Then decide whether a notification is still warranted.",
  );
  if (g.briefing) {
    lines.push(
      "6. A `briefing.due` event is present: the user expects their daily briefing. Deliver its summary via `notify` (urgency normal) nearly verbatim, lightly polished in JARVIS's voice. Fold any other noteworthy events into the same message.",
    );
  }
  if (g.heartbeatOnly) {
    lines.push("7. This pulse contains only a heartbeat. Unless a quick read-only check reveals something time-sensitive, call `stay_quiet`.");
  }
  lines.push(
    `8. Always finish by calling exactly one of \`notify\` or \`stay_quiet\`. Notification channels: ${g.channels.join(", ") || "web"}; the \`channel\` argument may narrow to one of them.`,
  );
  lines.push("9. That call is the whole report. After it, end the turn: no summary, no explanation, no closing prose (nobody reads it).");
  lines.push(`Current time: ${formatHHMM(localParts(now, g.timezone).hour * 60 + localParts(now, g.timezone).minute)}.`);
  return lines.join("\n");
}
