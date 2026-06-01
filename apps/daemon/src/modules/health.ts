import type { HealthSummary, HealthSeries } from "@jarvis/shared";
import * as repo from "../db/repo";
import { askClaudeOnce } from "../brain";
import { now } from "../util/ids";

// Apple Health identifiers we surface, with how to aggregate the daily rollup.
const CATALOG: { metric: string; label: string; agg: "sum" | "avg" }[] = [
  { metric: "HKQuantityTypeIdentifierStepCount", label: "Steps", agg: "sum" },
  { metric: "SleepHours", label: "Sleep (hours)", agg: "sum" },
  { metric: "HKQuantityTypeIdentifierRestingHeartRate", label: "Resting HR", agg: "avg" },
  { metric: "HKQuantityTypeIdentifierHeartRateVariabilitySDNN", label: "HRV (SDNN)", agg: "avg" },
  { metric: "HKQuantityTypeIdentifierActiveEnergyBurned", label: "Active energy", agg: "sum" },
  { metric: "HKQuantityTypeIdentifierAppleExerciseTime", label: "Exercise (min)", agg: "sum" },
  { metric: "HKQuantityTypeIdentifierBodyMass", label: "Weight", agg: "avg" },
];

function daysAgoStr(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().slice(0, 10);
}

export function composeHealthSummary(days = 30): HealthSummary {
  const since = daysAgoStr(days);
  const series: HealthSeries[] = [];
  for (const c of CATALOG) {
    const rows = repo.listHealthByMetric(c.metric, since);
    if (!rows.length) continue;
    const points = rows.map((r) => ({ day: r.day, value: c.agg === "sum" ? r.sum ?? 0 : r.avg ?? 0 }));
    const vals = points.map((p) => p.value);
    const average = vals.reduce((a, b) => a + b, 0) / vals.length;
    series.push({
      metric: c.metric,
      label: c.label,
      unit: rows[rows.length - 1].unit ?? null,
      agg: c.agg,
      points,
      average,
      latest: points[points.length - 1].value,
    });
  }
  return {
    generatedAt: now(),
    days,
    hasData: series.length > 0,
    totalDays: repo.healthDayCount(),
    lastIngestAt: Number(repo.getSetting("lastHealthIngestAt", 0)) || null,
    series,
  };
}

/** One-line health stat for the daily briefing (or null if no data). */
export function healthBriefingLine(): string | null {
  const s = composeHealthSummary(7);
  if (!s.hasData) return null;
  const bits: string[] = [];
  for (const x of s.series) {
    if (x.average == null) continue;
    if (x.label === "Steps") bits.push(`${Math.round(x.average).toLocaleString()} steps`);
    else if (x.label === "Sleep (hours)") bits.push(`${x.average.toFixed(1)}h sleep`);
    else if (x.label === "Resting HR") bits.push(`${Math.round(x.average)} bpm resting HR`);
  }
  return bits.length ? `7-day avg: ${bits.join(", ")}.` : null;
}

export async function healthInsights(): Promise<string> {
  const s = composeHealthSummary(30);
  if (!s.hasData) return "No health data yet — upload your Apple Health export to get recommendations.";
  const facts = s.series
    .map((x) => `${x.label}: 30-day avg ${x.average?.toFixed(1)} ${x.unit || ""}, latest ${x.latest?.toFixed(1)}`)
    .join("\n");
  const prompt =
    `You are a supportive health coach. Based ONLY on this 30-day Apple Health summary, give exactly 3 short, specific, encouraging recommendations covering sleep, activity, and recovery. No preamble, just 3 bullet points.\n\n${facts}`;
  return askClaudeOnce(prompt);
}
