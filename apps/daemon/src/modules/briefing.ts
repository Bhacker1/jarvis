// Daily briefing (Mark I, kept). Mark II: the scheduler no longer pushes
// directly — it emits a `briefing.due` event into the Pulse engine, which
// delivers the briefing through the user's channels (respecting quiet hours and
// folding in anything else noteworthy). `runBriefing(true)` still pushes
// directly for the manual `/api/briefing/run` route.
import type { Briefing, CalendarEvent } from "@jarvis/shared";
import * as repo from "../db/repo";
import { queue } from "../orchestrator";
import { calendarListEvents, googleStatus } from "../integrations/google";
import { healthBriefingLine } from "./health";
import { sendPushToAll } from "../push";
import { emitEvent } from "../core/host";
import { now } from "../util/ids";
import { log, warn } from "../util/log";

function greeting(): string {
  const h = new Date().getHours();
  return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

export async function composeBriefing(): Promise<Briefing> {
  const tasks = repo.listTasks().filter((t) => t.status !== "done").slice(0, 8);
  const deals = repo.listDeals().filter((d) => d.stage !== "won" && d.stage !== "lost").slice(0, 8);
  let events: CalendarEvent[] = [];
  try {
    if (googleStatus().connected) events = await calendarListEvents(6);
  } catch {
    /* calendar is best-effort */
  }
  const runningJobs = queue.runningCount + queue.queuedCount;

  const parts: string[] = [];
  parts.push(`${tasks.length} open task${tasks.length === 1 ? "" : "s"}`);
  parts.push(`${deals.length} active deal${deals.length === 1 ? "" : "s"}`);
  if (events.length) parts.push(`${events.length} event${events.length === 1 ? "" : "s"} on your calendar`);
  if (runningJobs) parts.push(`${runningJobs} Claude Code job${runningJobs === 1 ? "" : "s"} in flight`);

  const health = healthBriefingLine();
  return {
    generatedAt: now(),
    greeting: greeting(),
    openTasks: tasks.map((t) => ({ id: t.id, title: t.title })),
    activeDeals: deals.map((d) => ({ id: d.id, title: d.title, stage: d.stage })),
    events,
    runningJobs,
    summary: `${greeting()}. You have ${parts.join(", ")}.` + (health ? ` ${health}` : ""),
  };
}

/** Manual run: compose and (optionally) push directly, bypassing the pulse engine. */
export async function runBriefing(push = true): Promise<Briefing> {
  const b = await composeBriefing();
  if (push) await sendPushToAll({ title: "☀️ Daily briefing", body: b.summary, url: "/" });
  repo.setSetting("lastBriefingDay", new Date().toDateString());
  return b;
}

function dayKeyLocal(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Compose the briefing and emit `briefing.due` for the Pulse engine (fingerprint
 * = one per local day). Falls back to a direct push when the event cannot be
 * emitted (persistence failure) so the briefing is never silently lost.
 * Returns the composed briefing.
 */
export async function emitBriefingDue(reason = "scheduled"): Promise<Briefing> {
  const b = await composeBriefing();
  const d = new Date();
  const dayKey = dayKeyLocal(d);
  let emitted = false;
  try {
    const ev = emitEvent(
      {
        type: "briefing.due",
        title: "Daily briefing",
        source: "briefing",
        urgency: "normal",
        fingerprint: `briefing-${dayKey}`,
        data: {
          summary: b.summary,
          greeting: b.greeting,
          openTasks: b.openTasks.length,
          activeDeals: b.activeDeals.length,
          events: b.events.slice(0, 6).map((e) => ({ title: e.summary, start: e.start ?? null })),
          runningJobs: b.runningJobs,
          reason,
        },
      },
      "briefing",
    );
    emitted = ev !== null;
    if (!ev) log("briefing.due already emitted today (deduped)");
  } catch (e) {
    warn("could not emit briefing.due:", (e as Error).message);
  }
  if (!emitted && reason !== "pulse-scheduler") {
    // Nothing persisted the event (DB failure) — do not lose the briefing.
    try {
      await sendPushToAll({ title: "☀️ Daily briefing", body: b.summary, url: "/" });
    } catch (e) {
      warn("briefing push fallback failed:", (e as Error).message);
    }
  }
  repo.setSetting("lastBriefingDay", d.toDateString());
  return b;
}

let timer: ReturnType<typeof setInterval> | null = null;
let firedDay = ""; // in-process guard against double-fire within a run
export function startBriefingScheduler() {
  if (timer) return;
  timer = setInterval(() => {
    try {
      const hour = Number(repo.getSetting("briefingHour", 8));
      const d = new Date();
      const today = d.toDateString();
      // Local time is intentional: the daemon runs on the user's own Mac.
      if (d.getHours() !== hour) return;
      if (firedDay === today || repo.getSetting("lastBriefingDay", "") === today) return;
      // Mark BEFORE the async work so a crash mid-way can't double-fire later.
      firedDay = today;
      repo.setSetting("lastBriefingDay", today);
      emitBriefingDue("scheduled")
        .then(() => log("daily briefing handed to the pulse engine"))
        .catch((e) => warn("daily briefing failed:", (e as Error).message));
    } catch {
      /* ignore */
    }
  }, 60_000);
  (timer as unknown as { unref?: () => void }).unref?.();
}

export function stopBriefingScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}
