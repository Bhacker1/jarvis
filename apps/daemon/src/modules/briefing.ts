import type { Briefing, CalendarEvent } from "@jarvis/shared";
import * as repo from "../db/repo";
import { queue } from "../orchestrator";
import { calendarListEvents, googleStatus } from "../integrations/google";
import { healthBriefingLine } from "./health";
import { sendPushToAll } from "../push";
import { now } from "../util/ids";
import { log } from "../util/log";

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

export async function runBriefing(push = true): Promise<Briefing> {
  const b = await composeBriefing();
  if (push) await sendPushToAll({ title: "☀️ Daily briefing", body: b.summary, url: "/" });
  repo.setSetting("lastBriefingDay", new Date().toDateString());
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
      // Mark BEFORE the async push so a crash mid-push can't double-fire later.
      firedDay = today;
      repo.setSetting("lastBriefingDay", today);
      runBriefing(true)
        .then(() => log("daily briefing pushed"))
        .catch(() => {});
    } catch {
      /* ignore */
    }
  }, 60_000);
}
