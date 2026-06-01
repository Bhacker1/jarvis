import { z } from "zod";

export const HealthPoint = z.object({ day: z.string(), value: z.number() });
export type HealthPoint = z.infer<typeof HealthPoint>;

export const HealthSeries = z.object({
  metric: z.string(),
  label: z.string(),
  unit: z.string().nullable().optional(),
  agg: z.enum(["sum", "avg"]),
  points: z.array(HealthPoint),
  average: z.number().nullable().optional(),
  latest: z.number().nullable().optional(),
});
export type HealthSeries = z.infer<typeof HealthSeries>;

export const HealthSummary = z.object({
  generatedAt: z.number(),
  days: z.number(),
  hasData: z.boolean(),
  totalDays: z.number(),
  lastIngestAt: z.number().nullable().optional(),
  series: z.array(HealthSeries),
});
export type HealthSummary = z.infer<typeof HealthSummary>;

/** WS channel key for live ingestion progress. */
export const HEALTH_CHANNEL = "health:ingest";
