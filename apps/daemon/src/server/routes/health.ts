import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { HEALTH_CHANNEL } from "@jarvis/shared";
import { UPLOADS_DIR } from "../../config";
import { hub } from "../ws";
import * as repo from "../../db/repo";
import { now } from "../../util/ids";
import { log } from "../../util/log";
import { ingestExportZip } from "../../health/ingest/parser";
import { composeHealthSummary, healthInsights } from "../../modules/health";

const r = new Hono();

let ingesting = false;
let seq = 0;
const emit = (type: string, payload: unknown) => {
  seq += 1;
  hub.jobEvent({ seq, jobId: HEALTH_CHANNEL, type: type as any, payload, at: now() });
};

r.get("/summary", (c) => c.json(composeHealthSummary(Number(c.req.query("days") || 30))));

r.get("/status", (c) =>
  c.json({
    ingesting,
    totalDays: repo.healthDayCount(),
    metrics: repo.distinctHealthMetrics().length,
    lastIngestAt: Number(repo.getSetting("lastHealthIngestAt", 0)) || null,
  }),
);

r.post("/insights", async (c) => {
  try {
    return c.json({ text: await healthInsights() });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

r.post("/upload", async (c) => {
  if (ingesting) return c.json({ error: "an ingestion is already running" }, 409);
  const body = c.req.raw.body;
  if (!body) return c.json({ error: "no file body" }, 400);

  // Stream the (possibly large) zip straight to disk — never buffer in RAM.
  const zipPath = path.join(UPLOADS_DIR, "export.zip");
  const sink = Bun.file(zipPath).writer();
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      sink.write(value);
    }
  } finally {
    await sink.end();
  }

  ingesting = true;
  seq = 0;
  emit("status", { status: "running" });
  log("health ingest started");

  // Parse in the background; progress streams over WS on HEALTH_CHANNEL.
  ingestExportZip(zipPath, (records) => emit("progress", { records }))
    .then((res) => {
      repo.setSetting("lastHealthIngestAt", now());
      emit("result", res);
      emit("status", { status: "succeeded" });
      log(`health ingest done: ${res.records} records, ${res.metrics} rollups, ${res.days} days`);
    })
    .catch((e) => {
      emit("error", { message: (e as Error).message });
      emit("status", { status: "failed" });
    })
    .finally(() => {
      ingesting = false;
      try {
        fs.unlinkSync(zipPath);
      } catch {
        /* ignore */
      }
    });

  return c.json({ ok: true }, 202);
});

export default r;
