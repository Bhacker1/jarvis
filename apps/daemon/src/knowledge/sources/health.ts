// Apple Health rollups, summarised as two documents (7-day and 30-day).
import { composeHealthSummary } from "../../modules/health";
import type { KnowledgeSource } from "../types";

function render(days: number): { title: string; text: string } | null {
  const s = composeHealthSummary(days);
  if (!s.hasData) return null;
  const lines = [`Health summary, last ${days} days (${s.totalDays} days of data on file).`];
  for (const x of s.series) {
    const avg = x.average != null ? Number(x.average.toFixed(1)) : null;
    const latest = x.latest != null ? Number(x.latest.toFixed(1)) : null;
    const last = x.points[x.points.length - 1];
    lines.push(`${x.label}: average ${avg ?? "n/a"}${x.unit ? ` ${x.unit}` : ""}, latest ${latest ?? "n/a"}${last ? ` on ${last.day}` : ""} (${x.agg} per day, ${x.points.length} days)`);
  }
  return { title: `Health summary (${days} days)`, text: lines.join("\n") };
}

export const healthSource: KnowledgeSource = {
  id: "health",
  label: "Health summary",
  cheap: true,
  status: () => (composeHealthSummary(30).hasData ? { state: "ready" } : { state: "unavailable", detail: "no Apple Health data ingested yet" }),
  async ingest(ctx) {
    for (const days of [7, 30]) {
      const doc = render(days);
      if (doc) ctx.upsert({ sourceRef: `summary:${days}d`, ...doc });
      else ctx.remove(`summary:${days}d`);
    }
  },
};
