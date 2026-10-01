// oura connector — Oura API v2 with a personal access token (secret `oura.token`).
import { z } from "zod/v4";
import type { Connector, ConnectorRequirement, ToolContext } from "@jarvis/core";
import { apiRequest, bearer, credentialStatus, defineTool, isoDate, requireSecret, textResult, timedTest, userTz } from "../_util/comms-common";

const API = "https://api.ouraring.com/v2/usercollection";
const TOKEN_HINT = "https://cloud.ouraring.com/personal-access-tokens → Create a new personal access token → paste into `oura.token`.";
const requirements: ConnectorRequirement[] = [{ key: "oura.token", label: "Oura personal access token", kind: "secret", help: TOKEN_HINT }];

type Rec = Record<string, unknown>;
type Ctx = Pick<ToolContext, "getSecret" | "getSetting" | "signal">;

async function oura<T = Rec>(ctx: Ctx, path: string, query: Record<string, string | undefined>): Promise<T[]> {
  const token = requireSecret(ctx, "oura.token", TOKEN_HINT);
  const r = await apiRequest<{ data: T[] }>(API + path, { headers: bearer(token), query, service: "Oura", signal: ctx.signal });
  return r.json?.data ?? [];
}

const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const secsToHm = (s: number | null): string => (s === null ? "?" : `${Math.floor(s / 3600)}h${String(Math.round((s % 3600) / 60)).padStart(2, "0")}`);

export interface OuraDay {
  day: string;
  sleepScore: number | null;
  readinessScore: number | null;
  activityScore: number | null;
  totalSleep: number | null; // seconds
  efficiency: number | null;
  restingHr: number | null;
  hrv: number | null;
  steps: number | null;
  activeCalories: number | null;
  temperatureDeviation: number | null;
}

/** Merge daily_sleep / daily_readiness / daily_activity / sleep records by day (pure). */
export function mergeOuraDays(sleep: Rec[], readiness: Rec[], activity: Rec[], sessions: Rec[]): OuraDay[] {
  const map = new Map<string, OuraDay>();
  const get = (day: string): OuraDay => {
    let d = map.get(day);
    if (!d) {
      d = { day, sleepScore: null, readinessScore: null, activityScore: null, totalSleep: null, efficiency: null, restingHr: null, hrv: null, steps: null, activeCalories: null, temperatureDeviation: null };
      map.set(day, d);
    }
    return d;
  };
  for (const s of sleep) get(String(s.day)).sleepScore = n(s.score);
  for (const r of readiness) {
    const d = get(String(r.day));
    d.readinessScore = n(r.score);
    d.temperatureDeviation = n(r.temperature_deviation);
  }
  for (const a of activity) {
    const d = get(String(a.day));
    d.activityScore = n(a.score);
    d.steps = n(a.steps);
    d.activeCalories = n(a.active_calories);
  }
  // The detailed `sleep` collection has several records per day (naps); take the longest.
  for (const s of sessions) {
    const d = get(String(s.day));
    const total = n(s.total_sleep_duration);
    if (total !== null && (d.totalSleep === null || total > d.totalSleep)) {
      d.totalSleep = total;
      d.efficiency = n(s.efficiency);
      d.restingHr = n(s.lowest_heart_rate);
      d.hrv = n(s.average_hrv);
    }
  }
  return [...map.values()].sort((a, b) => a.day.localeCompare(b.day));
}

export function renderOuraDays(days: OuraDay[]): string {
  if (!days.length) return "No Oura data in the window (the ring may not have synced yet).";
  return days
    .map((d) => `${d.day}: sleep ${d.sleepScore ?? "?"} (${secsToHm(d.totalSleep)}${d.efficiency !== null ? `, ${d.efficiency}% eff` : ""}) · readiness ${d.readinessScore ?? "?"}${d.hrv !== null ? ` · HRV ${Math.round(d.hrv)}` : ""}${d.restingHr !== null ? ` · RHR ${d.restingHr}` : ""} · activity ${d.activityScore ?? "?"}${d.steps !== null ? ` (${d.steps.toLocaleString("en-US")} steps)` : ""}${d.temperatureDeviation !== null && Math.abs(d.temperatureDeviation) >= 0.3 ? ` · temp ${d.temperatureDeviation > 0 ? "+" : ""}${d.temperatureDeviation.toFixed(1)}°` : ""}`)
    .join("\n");
}

export const ouraConnector: Connector = {
  id: "oura",
  name: "Oura",
  category: "health",
  description: "Daily sleep, readiness and activity scores from the Oura ring, with sleep duration, HRV and resting heart rate.",
  icon: "activity",
  requirements,
  guidance: "Oura 'day' for sleep is the morning the user woke up. Scores are 0–100; readiness under 70 or a temperature deviation ≥ +0.5° is worth mentioning gently. Data appears only after the ring syncs with the phone app.",
  status: (ctx) => credentialStatus(ctx, requirements, "Token present."),
  tools: () => [
    defineTool({
      name: "oura_daily",
      description: "Oura daily summary for the last N days (default 7): sleep score + duration + efficiency, readiness score, HRV, resting HR, activity score and steps per day.",
      inputSchema: z.object({
        days: z.number().int().min(1).max(60).default(7).describe("How many days back, including today."),
        format: z.enum(["text", "json"]).default("text"),
      }),
      risk: "read",
      async run(ctx, input) {
        const tz = userTz(ctx);
        const end = isoDate(new Date(), tz);
        const start = isoDate(new Date(Date.now() - (input.days - 1) * 86_400_000), tz);
        const query = { start_date: start, end_date: end };
        const [sleep, readiness, activity, sessions] = await Promise.all([oura(ctx, "/daily_sleep", query), oura(ctx, "/daily_readiness", query), oura(ctx, "/daily_activity", query), oura(ctx, "/sleep", query)]);
        const days = mergeOuraDays(sleep, readiness, activity, sessions);
        if (input.format === "json") return { content: [{ type: "json", value: days }], summary: `${days.length} Oura days` };
        return textResult(`Oura ${start} → ${end}:\n${renderOuraDays(days)}`, `Oura: ${days.length} day(s)`);
      },
    }),
    defineTool({
      name: "oura_sleep_detail",
      description: "Detailed Oura sleep sessions for a day (default: last night): bedtime, wake time, total/deep/REM/light sleep, latency, efficiency, lowest HR, average HRV, breathing rate.",
      inputSchema: z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD (the morning you woke up). Default today.") }),
      risk: "read",
      async run(ctx, input) {
        const day = input.day ?? isoDate(new Date(), userTz(ctx));
        const sessions = await oura(ctx, "/sleep", { start_date: day, end_date: day });
        if (!sessions.length) return textResult(`No Oura sleep sessions recorded for ${day}.`);
        const lines = sessions.map((s) => {
          const t = (k: string) => (typeof s[k] === "string" ? String(s[k]).slice(11, 16) : "?");
          return `${String(s.type ?? "sleep")}: ${t("bedtime_start")} → ${t("bedtime_end")} · total ${secsToHm(n(s.total_sleep_duration))} (deep ${secsToHm(n(s.deep_sleep_duration))}, REM ${secsToHm(n(s.rem_sleep_duration))}, light ${secsToHm(n(s.light_sleep_duration))}, awake ${secsToHm(n(s.awake_time))}) · latency ${Math.round((n(s.latency) ?? 0) / 60)} min · efficiency ${s.efficiency ?? "?"}% · lowest HR ${s.lowest_heart_rate ?? "?"} · HRV ${s.average_hrv ?? "?"} · breathing ${s.average_breath ?? "?"}/min`;
        });
        return textResult(`Oura sleep for ${day}:\n${lines.join("\n")}`, `Oura sleep ${day}`);
      },
    }),
  ],
  selfTest: (ctx) =>
    timedTest(async () => {
      const token = requireSecret(ctx, "oura.token", TOKEN_HINT);
      const r = await apiRequest<Rec>(`${API}/personal_info`, { headers: bearer(token), service: "Oura" });
      return `Oura token valid (age ${String(r.json?.age ?? "?")}, ${String(r.json?.biological_sex ?? "")}).`.replace(", )", ")");
    }),
};
