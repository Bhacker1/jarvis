// Host connector: Apple Health rollups ingested by Mark I (modules/health.ts + repo health functions).
import { z } from "zod/v4";
import type { Connector, Tool } from "@jarvis/core";
import * as repo from "../../db/repo";
import { composeHealthSummary, healthInsights } from "../../modules/health";
import { defineTool, needsSetup, ready, textResult } from "./_util";

/** Friendly aliases → HealthKit identifiers stored in `health_metrics`. */
export const METRIC_ALIASES: Record<string, string> = {
  steps: "HKQuantityTypeIdentifierStepCount",
  step_count: "HKQuantityTypeIdentifierStepCount",
  sleep: "SleepHours",
  sleep_hours: "SleepHours",
  resting_hr: "HKQuantityTypeIdentifierRestingHeartRate",
  resting_heart_rate: "HKQuantityTypeIdentifierRestingHeartRate",
  hrv: "HKQuantityTypeIdentifierHeartRateVariabilitySDNN",
  active_energy: "HKQuantityTypeIdentifierActiveEnergyBurned",
  calories: "HKQuantityTypeIdentifierActiveEnergyBurned",
  exercise: "HKQuantityTypeIdentifierAppleExerciseTime",
  exercise_minutes: "HKQuantityTypeIdentifierAppleExerciseTime",
  weight: "HKQuantityTypeIdentifierBodyMass",
  body_mass: "HKQuantityTypeIdentifierBodyMass",
};

const SUM_METRICS = new Set(["HKQuantityTypeIdentifierStepCount", "SleepHours", "HKQuantityTypeIdentifierActiveEnergyBurned", "HKQuantityTypeIdentifierAppleExerciseTime"]);

export function resolveMetric(input: string): string {
  const key = input.trim();
  if (METRIC_ALIASES[key.toLowerCase()]) return METRIC_ALIASES[key.toLowerCase()]!;
  const known = repo.distinctHealthMetrics();
  const exact = known.find((m) => m === key || m.toLowerCase() === key.toLowerCase());
  if (exact) return exact;
  const fuzzy = known.filter((m) => m.toLowerCase().includes(key.toLowerCase()));
  if (fuzzy.length === 1) return fuzzy[0]!;
  throw new Error(`unknown metric "${input}". Known: ${[...Object.keys(METRIC_ALIASES).slice(0, 8), ...known.slice(0, 10)].join(", ")}`);
}

function daysAgoStr(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().slice(0, 10);
}

function fmt(n: number | null | undefined, digits = 1): string {
  if (n == null || !Number.isFinite(n)) return "–";
  return Math.abs(n) >= 100 ? Math.round(n).toLocaleString() : n.toFixed(digits);
}

export function healthTools(): Tool[] {
  return [
    defineTool({
      name: "health_summary",
      description: "Summarise the user's Apple Health data (steps, sleep, resting HR, HRV, active energy, exercise, weight) over the last N days: averages + latest values.",
      inputSchema: z.object({ days: z.number().int().min(1).max(365).default(30) }),
      risk: "read",
      run(_ctx, input) {
        const s = composeHealthSummary(input.days);
        if (!s.hasData) return textResult("No Apple Health data has been imported yet. The user can upload an Apple Health export in Health.", "no health data");
        const lines = s.series.map((x) => `• ${x.label}: avg ${fmt(x.average)}${x.unit ? ` ${x.unit}` : ""} over ${x.points.length} day${x.points.length === 1 ? "" : "s"}, latest ${fmt(x.latest)} (${x.points[x.points.length - 1]?.day ?? ""})`);
        return { content: [{ type: "text", text: `Last ${s.days} days (${s.totalDays} days on record):\n${lines.join("\n")}` }, { type: "json", value: s }], summary: `${s.series.length} metrics over ${s.days} days` };
      },
    }),
    defineTool({
      name: "health_trend",
      description: "Daily series for one metric over N days, with first/second-half comparison. Metric: steps | sleep | resting_hr | hrv | active_energy | exercise | weight (or a HealthKit identifier).",
      inputSchema: z.object({
        metric: z.string().min(1).describe("Alias or HKQuantityTypeIdentifier…"),
        days: z.number().int().min(2).max(365).default(30),
      }),
      risk: "read",
      run(_ctx, input) {
        const metric = resolveMetric(input.metric);
        const rows = repo.listHealthByMetric(metric, daysAgoStr(input.days));
        if (!rows.length) return textResult(`No ${input.metric} data in the last ${input.days} days.`, "no data");
        const useSum = SUM_METRICS.has(metric);
        const points = rows.map((r) => ({ day: r.day, value: useSum ? r.sum ?? 0 : r.avg ?? 0 }));
        const half = Math.floor(points.length / 2);
        const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
        const first = mean(points.slice(0, half).map((p) => p.value));
        const second = mean(points.slice(half).map((p) => p.value));
        const change = first && second != null ? ((second - first) / first) * 100 : null;
        const unit = rows[rows.length - 1]!.unit ?? "";
        const text = [
          `${input.metric} (${metric}), ${points.length} days:`,
          `avg ${fmt(mean(points.map((p) => p.value)))} ${unit}; min ${fmt(Math.min(...points.map((p) => p.value)))}, max ${fmt(Math.max(...points.map((p) => p.value)))}`,
          change != null ? `trend: ${change >= 0 ? "+" : ""}${change.toFixed(0)}% (second half vs first half)` : null,
          points.slice(-14).map((p) => `${p.day}: ${fmt(p.value)}`).join("\n"),
        ]
          .filter(Boolean)
          .join("\n");
        return { content: [{ type: "text", text }, { type: "json", value: { metric, unit, points, average: mean(points.map((p) => p.value)), changePct: change } }], summary: `${input.metric}: ${points.length} days` };
      },
    }),
    defineTool({
      name: "health_insights",
      description: "Three short coaching recommendations (sleep, activity, recovery) generated from the last 30 days of Apple Health data.",
      inputSchema: z.object({}),
      risk: "read",
      async run() {
        const text = await healthInsights();
        return textResult(text, "health insights");
      },
    }),
  ];
}

export const appleHealthConnector: Connector = {
  id: "apple_health",
  name: "Apple Health",
  category: "health",
  icon: "heart-pulse",
  description: "Daily rollups from the user's Apple Health export: steps, sleep, resting heart rate, HRV, energy, exercise, weight — plus coaching insights.",
  requirements: [{ key: "health.export", label: "Apple Health export", kind: "permission", help: "On iPhone: Health → profile → Export All Health Data, then upload the zip in JARVIS → Health.", optional: true }],
  guidance: "Health data is personal: report it plainly, never moralise. Use health_summary for an overview, health_trend for one metric, and health_insights only when the user asks for advice.",
  status: () => {
    try {
      const days = repo.healthDayCount();
      if (!days) return needsSetup("No Apple Health data imported yet (Health → upload export).", ["health.export"]);
      const last = Number(repo.getSetting("lastHealthIngestAt", 0)) || null;
      return ready(`${days} days of data${last ? `, last import ${new Date(last).toISOString().slice(0, 10)}` : ""}`);
    } catch (e) {
      return { state: "error", detail: (e as Error).message };
    }
  },
  tools: () => healthTools(),
  async selfTest() {
    const t0 = Date.now();
    try {
      const days = repo.healthDayCount();
      const metrics = repo.distinctHealthMetrics().length;
      return { ok: true, detail: days ? `${days} days, ${metrics} metrics` : "no data imported yet", durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
};
