// /api/jobs carries the live progress estimate (JobProgressInfo) on every job, via the Hono router.
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import type { Job } from "@jarvis/shared";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = `${process.env.TMPDIR || "/tmp"}/jarvis-test-jobs-route-${process.pid}`;
fs.mkdirSync(process.env.JARVIS_DATA_DIR, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const repo = await import("../../db/repo");
const tracker = await import("../../orchestrator/progress-tracker");
const app = (await import("../routes/jobs")).default;

afterAll(() => {
  tracker.resetProgressTracker();
  for (const t of ["jobs", "job_events", "projects"]) client.sqlite.exec(`DELETE FROM ${t}`);
  fs.rmSync(process.env.JARVIS_DATA_DIR!, { recursive: true, force: true });
});

describe("GET /api/jobs progress fields", () => {
  test("queued and succeeded jobs carry their estimate in the list and in the detail", async () => {
    const project = repo.upsertProject({ name: "demo", path: "/tmp/jarvis-jobs-route-demo" });
    const mk = (title: string) => repo.createJob({ projectId: project.id, title, prompt: "p", permissionMode: "bypassPermissions" });
    const done = mk("done");
    const queued = mk("queued");
    const t0 = Date.now() - 60_000;
    repo.updateJob(done.id, { status: "succeeded", startedAt: t0 - 900_000, finishedAt: t0 });
    repo.insertJobEvent({ seq: 1, jobId: done.id, type: "result", payload: { isError: false, durationMs: 612_000 }, at: t0 - 1000 });
    repo.insertJobEvent({ seq: 2, jobId: done.id, type: "status", payload: { status: "succeeded" }, at: t0 });

    const res = await app.request("/");
    expect(res.status).toBe(200);
    const byId = new Map(((await res.json()) as Job[]).map((j) => [j.id, j]));

    const q = byId.get(queued.id)!;
    expect(q.progress).toBe(0);
    expect(q.progressPhase).toBe("queued");
    expect(q.queuePosition).toBe(1);
    expect(typeof q.startsInSec).toBe("number");
    expect(typeof q.etaSec).toBe("number");

    const d = byId.get(done.id)!;
    expect(d.progress).toBe(100);
    expect(d.etaSec).toBe(0);
    expect(d.ranSec).toBe(612);

    const detail = await app.request(`/${done.id}`);
    expect(detail.status).toBe(200);
    const body = (await detail.json()) as { job: Job; events: unknown[] };
    expect(body.job.progress).toBe(100);
    expect(body.events).toHaveLength(2);
  });
});
