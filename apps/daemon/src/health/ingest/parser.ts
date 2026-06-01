import { SaxesParser } from "saxes";
import * as repo from "../../db/repo";
import type { HealthRollup } from "../../db/repo";
import { warn } from "../../util/log";

// Apple Health `export.xml` can be hundreds of MB to multiple GB. We pipe a
// streaming `unzip -p` of just that entry into a SAX parser, read <Record>
// ATTRIBUTES ONLY, and accumulate a bounded (metric, day) rollup map — so
// resident memory stays flat regardless of the file size.

async function sh(cmd: string[]): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  return out;
}

async function findExportEntry(zipPath: string): Promise<string> {
  const list = (await sh(["unzip", "-Z1", zipPath])).split("\n").map((s) => s.trim());
  const match = list.find((l) => /export\.xml$/i.test(l) && !/cda/i.test(l));
  return match || "apple_health_export/export.xml";
}

export interface IngestResult {
  records: number;
  metrics: number;
  days: number;
}

export async function ingestExportZip(
  zipPath: string,
  onProgress: (records: number) => void,
): Promise<IngestResult> {
  const entry = await findExportEntry(zipPath);
  const proc = Bun.spawn(["unzip", "-p", zipPath, entry], { stdout: "pipe", stderr: "ignore" });

  type Agg = { sum: number; min: number; max: number; count: number };
  const roll = new Map<string, Agg>(); // key: `${metric}\t${day}`
  const units = new Map<string, string>();
  let records = 0;

  const parser = new SaxesParser();
  parser.on("error", (e) => warn("health xml parse warning:", e.message));
  parser.on("opentag", (node) => {
    if (node.name !== "Record") return;
    const a = node.attributes as Record<string, string>;
    const type = a.type;
    const startDate = a.startDate;
    if (!type || !startDate) return;
    const day = startDate.slice(0, 10);
    if (day.length !== 10) return;

    let metric = type;
    let val: number;

    if (type === "HKCategoryTypeIdentifierSleepAnalysis") {
      // Count only actual asleep stages; value = duration in hours.
      if (!/Asleep/i.test(a.value || "")) return;
      const s = Date.parse(startDate);
      const e = Date.parse(a.endDate || "");
      if (!isFinite(s) || !isFinite(e) || e <= s) return;
      metric = "SleepHours";
      val = (e - s) / 3_600_000;
    } else {
      val = parseFloat(a.value);
      if (!isFinite(val)) return;
      if (a.unit) units.set(metric, a.unit);
    }

    const key = `${metric}\t${day}`;
    const r = roll.get(key);
    if (r) {
      r.sum += val;
      r.count += 1;
      if (val < r.min) r.min = val;
      if (val > r.max) r.max = val;
    } else {
      roll.set(key, { sum: val, min: val, max: val, count: 1 });
    }

    records += 1;
    if (records % 50_000 === 0) onProgress(records);
  });

  const decoder = new TextDecoder();
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.write(decoder.decode(value, { stream: true }));
    }
    parser.close();
  } finally {
    reader.releaseLock();
  }
  await proc.exited;

  // Flush bounded rollups to SQLite (single transaction).
  const days = new Set<string>();
  const rows: HealthRollup[] = [];
  for (const [key, r] of roll) {
    const [metric, day] = key.split("\t");
    days.add(day);
    rows.push({
      metric,
      day,
      unit: units.get(metric) ?? null,
      sum: r.sum,
      avg: r.sum / r.count,
      min: r.min,
      max: r.max,
      count: r.count,
    });
  }
  repo.upsertHealthRollups(rows);
  onProgress(records);
  return { records, metrics: roll.size, days: days.size };
}
