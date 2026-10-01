// whoop connector — WHOOP developer API (OAuth access token in secret `whoop.token`).
// Uses the v2 endpoints and falls back to v1 for older tokens.
import { z } from "zod/v4";
import type { Connector, ConnectorRequirement, ToolContext } from "@jarvis/core";
import { ApiError, apiRequest, bearer, credentialStatus, defineTool, fmtWhen, requireSecret, textResult, timedTest, userTz } from "../_util/comms-common";

const API = "https://api.prod.whoop.com/developer";
const TOKEN_HINT = "WHOOP tokens come from an OAuth app at https://developer.whoop.com (scopes read:recovery read:sleep read:cycles read:profile). Paste the access token into `whoop.token`; refresh it when WHOOP returns 401 (tokens last ~1 hour unless you store the refresh token in `whoop.refreshToken`).";
const requirements: ConnectorRequirement[] = [{ key: "whoop.token", label: "WHOOP access token", kind: "secret", help: TOKEN_HINT }];

type Rec = Record<string, unknown>;
type Ctx = Pick<ToolContext, "getSecret" | "getSetting" | "signal">;

async function whoop<T = Rec>(ctx: Ctx, path: string, query: Record<string, string | number | undefined> = {}): Promise<T> {
  const token = requireSecret(ctx, "whoop.token", TOKEN_HINT);
  try {
    const r = await apiRequest<T>(`${API}/v2${path}`, { headers: bearer(token), query, service: "WHOOP", signal: ctx.signal });
    return r.json as T;
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      const r = await apiRequest<T>(`${API}/v1${path}`, { headers: bearer(token), query, service: "WHOOP", signal: ctx.signal });
      return r.json as T;
    }
    if (e instanceof ApiError && e.status === 401) throw new Error(`${e.message}. WHOOP access tokens expire after about an hour — refresh it and update \`whoop.token\`.`);
    throw e;
  }
}

const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const msToHm = (ms: number | null): string => (ms === null ? "?" : `${Math.floor(ms / 3_600_000)}h${String(Math.round((ms % 3_600_000) / 60_000)).padStart(2, "0")}`);

export interface WhoopRecovery {
  cycleId: string;
  at: string;
  recovery: number | null;
  hrv: number | null;
  restingHr: number | null;
  spo2: number | null;
  skinTemp: number | null;
}

export function shapeRecovery(r0: unknown): WhoopRecovery {
  const r = (r0 ?? {}) as Rec;
  const s = (r.score ?? {}) as Rec;
  return { cycleId: String(r.cycle_id ?? ""), at: String(r.created_at ?? r.updated_at ?? ""), recovery: n(s.recovery_score), hrv: n(s.hrv_rmssd_milli), restingHr: n(s.resting_heart_rate), spo2: n(s.spo2_percentage), skinTemp: n(s.skin_temp_celsius) };
}

export interface WhoopSleep {
  id: string;
  start: string;
  end: string;
  nap: boolean;
  performance: number | null;
  efficiency: number | null;
  totalInBed: number | null; // ms
  light: number | null;
  deep: number | null;
  rem: number | null;
  awake: number | null;
  respiratoryRate: number | null;
  sleepNeeded: number | null; // ms
}

export function shapeSleep(s0: unknown): WhoopSleep {
  const s = (s0 ?? {}) as Rec;
  const sc = (s.score ?? {}) as Rec;
  const st = (sc.stage_summary ?? {}) as Rec;
  const need = (sc.sleep_needed ?? {}) as Rec;
  const needed = ["baseline_milli", "need_from_sleep_debt_milli", "need_from_recent_strain_milli", "need_from_recent_nap_milli"].reduce((acc, k) => acc + (n(need[k]) ?? 0), 0);
  return {
    id: String(s.id ?? ""),
    start: String(s.start ?? ""),
    end: String(s.end ?? ""),
    nap: Boolean(s.nap),
    performance: n(sc.sleep_performance_percentage),
    efficiency: n(sc.sleep_efficiency_percentage),
    totalInBed: n(st.total_in_bed_time_milli),
    light: n(st.total_light_sleep_time_milli),
    deep: n(st.total_slow_wave_sleep_time_milli),
    rem: n(st.total_rem_sleep_time_milli),
    awake: n(st.total_awake_time_milli),
    respiratoryRate: n(sc.respiratory_rate),
    sleepNeeded: needed || null,
  };
}

export interface WhoopCycle {
  id: string;
  start: string;
  end: string | null;
  strain: number | null;
  kilojoules: number | null;
  avgHr: number | null;
  maxHr: number | null;
}

export function shapeCycle(c0: unknown): WhoopCycle {
  const c = (c0 ?? {}) as Rec;
  const s = (c.score ?? {}) as Rec;
  return { id: String(c.id ?? ""), start: String(c.start ?? ""), end: typeof c.end === "string" ? c.end : null, strain: n(s.strain), kilojoules: n(s.kilojoule), avgHr: n(s.average_heart_rate), maxHr: n(s.max_heart_rate) };
}

export function renderRecoveries(list: WhoopRecovery[], tz?: string): string {
  if (!list.length) return "No WHOOP recoveries in the window.";
  return list.map((r) => `${fmtWhen(r.at, tz)}: recovery ${r.recovery ?? "?"}%${r.hrv !== null ? ` · HRV ${Math.round(r.hrv)} ms` : ""}${r.restingHr !== null ? ` · RHR ${r.restingHr}` : ""}${r.spo2 !== null ? ` · SpO₂ ${r.spo2.toFixed(1)}%` : ""}${r.skinTemp !== null ? ` · skin ${r.skinTemp.toFixed(1)}°C` : ""}`).join("\n");
}

export const whoopConnector: Connector = {
  id: "whoop",
  name: "WHOOP",
  category: "health",
  description: "WHOOP recovery, sleep and strain cycles (recovery %, HRV, resting HR, sleep stages, strain).",
  icon: "heart-pulse",
  requirements,
  guidance: "Recovery: green ≥ 67%, yellow 34–66%, red ≤ 33%. Strain is on a 0–21 scale. Tokens expire hourly; if WHOOP says 401 tell the user to refresh the token rather than retrying.",
  status: (ctx) => credentialStatus(ctx, requirements, "Access token present (expires ~hourly)."),
  tools: () => [
    defineTool({
      name: "whoop_recovery",
      description: "Latest WHOOP recoveries (default last 7): recovery %, HRV, resting heart rate, SpO₂ and skin temperature per day.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(25).default(7) }),
      risk: "read",
      async run(ctx, input) {
        const r = await whoop<{ records: unknown[] }>(ctx, "/recovery", { limit: input.limit });
        const list = (r.records ?? []).map(shapeRecovery);
        return textResult(renderRecoveries(list, userTz(ctx)), `${list.length} WHOOP recoveries`);
      },
    }),
    defineTool({
      name: "whoop_sleep",
      description: "Recent WHOOP sleeps (default last 7, naps flagged): bed/wake time, performance %, efficiency, time in bed, light/deep/REM/awake and respiratory rate.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(25).default(7), includeNaps: z.boolean().default(false) }),
      risk: "read",
      async run(ctx, input) {
        const r = await whoop<{ records: unknown[] }>(ctx, "/activity/sleep", { limit: input.limit + (input.includeNaps ? 0 : 5) });
        const tz = userTz(ctx);
        const list = (r.records ?? []).map(shapeSleep).filter((s) => input.includeNaps || !s.nap).slice(0, input.limit);
        const lines = list.map((s) => `${fmtWhen(s.start, tz)} → ${fmtWhen(s.end, tz).split(", ").pop()}${s.nap ? " (nap)" : ""}: performance ${s.performance ?? "?"}% · in bed ${msToHm(s.totalInBed)} (light ${msToHm(s.light)}, deep ${msToHm(s.deep)}, REM ${msToHm(s.rem)}, awake ${msToHm(s.awake)}) · efficiency ${s.efficiency ?? "?"}%${s.respiratoryRate !== null ? ` · ${s.respiratoryRate.toFixed(1)} breaths/min` : ""}${s.sleepNeeded ? ` · needed ${msToHm(s.sleepNeeded)}` : ""}`);
        return textResult(lines.join("\n") || "No WHOOP sleeps in the window.", `${list.length} WHOOP sleeps`);
      },
    }),
    defineTool({
      name: "whoop_cycles",
      description: "Recent WHOOP physiological cycles (days): strain score, calories (kcal), average and max heart rate; the current open cycle first.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(25).default(7) }),
      risk: "read",
      async run(ctx, input) {
        const r = await whoop<{ records: unknown[] }>(ctx, "/cycle", { limit: input.limit });
        const tz = userTz(ctx);
        const list = (r.records ?? []).map(shapeCycle);
        const lines = list.map((c) => `${fmtWhen(c.start, tz)}${c.end ? ` → ${fmtWhen(c.end, tz)}` : " (ongoing)"}: strain ${c.strain !== null ? c.strain.toFixed(1) : "?"}${c.kilojoules !== null ? ` · ${Math.round(c.kilojoules / 4.184)} kcal` : ""}${c.avgHr !== null ? ` · avg HR ${c.avgHr}` : ""}${c.maxHr !== null ? ` · max HR ${c.maxHr}` : ""}`);
        return textResult(lines.join("\n") || "No WHOOP cycles in the window.", `${list.length} WHOOP cycles`);
      },
    }),
  ],
  selfTest: (ctx) =>
    timedTest(async () => {
      const p = await whoop<Rec>(ctx, "/user/profile/basic");
      return `WHOOP token valid for ${String(p.first_name ?? "")} ${String(p.last_name ?? "")} (${String(p.email ?? "")}).`.replace(/\s+/g, " ");
    }),
};
