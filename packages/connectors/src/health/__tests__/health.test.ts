import { describe, expect, test } from "bun:test";
import { makeTestCtx, resultText } from "../../_util/sys-test-ctx";
import { healthConnectors } from "..";
import { mergeOuraDays, renderOuraDays } from "../oura";
import { renderRecoveries, shapeCycle, shapeRecovery, shapeSleep } from "../whoop";

describe("health connector contract", () => {
  test("needs_setup with exact keys; tools are read; missing token is explained", async () => {
    const { connectorCtx, toolCtx } = makeTestCtx();
    expect(healthConnectors.map((c) => c.id)).toEqual(["oura", "whoop"]);
    expect(await healthConnectors[0]!.status(connectorCtx)).toMatchObject({ state: "needs_setup", missing: ["oura.token"] });
    expect(await healthConnectors[1]!.status(connectorCtx)).toMatchObject({ state: "needs_setup", missing: ["whoop.token"] });
    for (const c of healthConnectors) {
      expect(c.category).toBe("health");
      for (const t of c.tools(connectorCtx)) expect(t.risk).toBe("read");
    }
    const r = await healthConnectors[0]!.tools(connectorCtx)[0]!.run(toolCtx, {});
    expect(r.isError).toBe(true);
    expect(resultText(r)).toContain("oura.token");
  });
});

describe("oura merging", () => {
  test("merges the four collections by day and keeps the longest sleep session", () => {
    const days = mergeOuraDays(
      [{ day: "2026-09-30", score: 85 }, { day: "2026-10-01", score: 70 }],
      [{ day: "2026-09-30", score: 80, temperature_deviation: 0.6 }],
      [{ day: "2026-09-30", score: 90, steps: 12000, active_calories: 500 }],
      [
        { day: "2026-09-30", total_sleep_duration: 1800, efficiency: 50, lowest_heart_rate: 60, average_hrv: 30 }, // nap
        { day: "2026-09-30", total_sleep_duration: 27000, efficiency: 92, lowest_heart_rate: 48, average_hrv: 55 },
      ],
    );
    expect(days.length).toBe(2);
    expect(days[0]).toEqual({ day: "2026-09-30", sleepScore: 85, readinessScore: 80, activityScore: 90, totalSleep: 27000, efficiency: 92, restingHr: 48, hrv: 55, steps: 12000, activeCalories: 500, temperatureDeviation: 0.6 });
    const text = renderOuraDays(days);
    expect(text.split("\n")[0]).toBe("2026-09-30: sleep 85 (7h30, 92% eff) · readiness 80 · HRV 55 · RHR 48 · activity 90 (12,000 steps) · temp +0.6°");
    expect(text.split("\n")[1]).toBe("2026-10-01: sleep 70 (?) · readiness ? · activity ?");
    expect(renderOuraDays([])).toMatch(/No Oura data/);
  });
});

describe("whoop shaping", () => {
  test("recovery, sleep (with sleep need) and cycle records", () => {
    const rec = shapeRecovery({ cycle_id: 1, created_at: "2026-10-01T06:00:00Z", score: { recovery_score: 72, hrv_rmssd_milli: 61.4, resting_heart_rate: 52, spo2_percentage: 97.2, skin_temp_celsius: 33.1 } });
    expect(rec).toEqual({ cycleId: "1", at: "2026-10-01T06:00:00Z", recovery: 72, hrv: 61.4, restingHr: 52, spo2: 97.2, skinTemp: 33.1 });
    expect(renderRecoveries([rec], "UTC")).toBe("Oct 1, 6:00 AM: recovery 72% · HRV 61 ms · RHR 52 · SpO₂ 97.2% · skin 33.1°C");
    const sleep = shapeSleep({ id: "s1", start: "2026-09-30T22:00:00Z", end: "2026-10-01T06:00:00Z", nap: false, score: { sleep_performance_percentage: 88, sleep_efficiency_percentage: 93, respiratory_rate: 14.2, stage_summary: { total_in_bed_time_milli: 28_800_000, total_light_sleep_time_milli: 14_400_000, total_slow_wave_sleep_time_milli: 7_200_000, total_rem_sleep_time_milli: 5_400_000, total_awake_time_milli: 1_800_000 }, sleep_needed: { baseline_milli: 27_000_000, need_from_sleep_debt_milli: 1_000_000, need_from_recent_strain_milli: 500_000, need_from_recent_nap_milli: -200_000 } } });
    expect(sleep).toMatchObject({ id: "s1", nap: false, performance: 88, efficiency: 93, totalInBed: 28_800_000, deep: 7_200_000, rem: 5_400_000, respiratoryRate: 14.2, sleepNeeded: 28_300_000 });
    expect(shapeCycle({ id: 9, start: "2026-10-01T04:00:00Z", end: null, score: { strain: 12.345, kilojoule: 8368, average_heart_rate: 70, max_heart_rate: 160 } })).toEqual({ id: "9", start: "2026-10-01T04:00:00Z", end: null, strain: 12.345, kilojoules: 8368, avgHr: 70, maxHr: 160 });
    expect(shapeRecovery({}).recovery).toBeNull();
  });
});
