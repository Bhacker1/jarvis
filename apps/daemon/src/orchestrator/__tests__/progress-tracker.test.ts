import { afterAll, afterEach, describe, expect, test } from "bun:test";
import type { JobEvent } from "@jarvis/shared";
// `_fixtures` must be the first project import: it pins the DB to :memory: before anything reaches db/client.
import { client, repo } from "../../connectors/__tests__/_fixtures";

const tracker = await import("../progress-tracker");
const { hub } = await import("../../server/ws");

afterEach(() => tracker.resetProgressTracker());
afterAll(() => {
  tracker.resetProgressTracker();
  for (const t of ["jobs", "job_events", "projects"]) client.sqlite.exec(`DELETE FROM ${t}`);
});

describe("progress tracker", () => {
  test("withProgress annotates running, queued, succeeded and failed jobs", () => {
    const project = repo.upsertProject({ name: "demo", path: "/tmp/jarvis-progress-demo" });
    const mk = (title: string) => repo.createJob({ projectId: project.id, title, prompt: "p", permissionMode: "bypassPermissions" });
    const done = mk("done");
    const running = mk("running");
    const queued = mk("queued");
    const failed = mk("failed");
    const done2 = mk("done2");

    const t0 = Date.now() - 90_000;
    let seq = 0;
    const feed = (jobId: string, type: JobEvent["type"], payload: unknown, at: number) => {
      const ev: JobEvent = { seq: ++seq, jobId, type, payload, at };
      repo.insertJobEvent(ev);
      tracker.ingestJobEvent(ev);
    };

    repo.updateJob(running.id, { status: "running", startedAt: t0 });
    feed(running.id, "status", { status: "running" }, t0);
    feed(running.id, "notification", { kind: "turn_start", text: "go", resume: false }, t0 + 1000);
    feed(running.id, "tool_use", { id: "a", name: "Read", input: { file_path: "/x/a.ts" }, parentToolUseId: null }, t0 + 5000);
    feed(running.id, "tool_use", { id: "b", name: "Edit", input: { file_path: "/x/a.ts" }, parentToolUseId: null }, t0 + 30_000);

    repo.updateJob(done.id, { status: "succeeded", startedAt: t0 - 3_600_000, finishedAt: t0 - 1000 });
    seq = 0;
    repo.insertJobEvent({ seq: 1, jobId: done.id, type: "result", payload: { isError: false, durationMs: 754_000 }, at: t0 - 2000 });
    repo.insertJobEvent({ seq: 2, jobId: done.id, type: "status", payload: { status: "succeeded" }, at: t0 - 1000 });

    repo.updateJob(done2.id, { status: "succeeded", startedAt: t0 - 7_200_000, finishedAt: t0 - 500 });
    repo.insertJobEvent({ seq: 1, jobId: done2.id, type: "result", payload: { isError: false, durationMs: 1_000_000 }, at: t0 - 600 });

    repo.updateJob(failed.id, { status: "failed", finishedAt: t0 });

    const byId = new Map(tracker.withProgress(repo.listJobs(10)).map((j) => [j.id, j]));

    const r = byId.get(running.id)!;
    expect(r.progress).toBeGreaterThanOrEqual(0);
    expect(r.progress).toBeLessThanOrEqual(97);
    expect(r.etaSec).toBeGreaterThan(0);
    expect(r.progressPhase).toBe("editing");

    const q = byId.get(queued.id)!;
    expect(q.queuePosition).toBe(1);
    expect(q.startsInSec).toBe(0); // default concurrency 2, one running → a free slot
    expect(q.progressPhase).toBe("queued");
    expect(q.etaSec).toBe((754 + 1000) / 2); // free slot → etaSec = prior = median of the succeeded jobs' last-result run times

    const d = byId.get(done.id)!;
    expect(d.progress).toBe(100);
    expect(d.ranSec).toBe(754);
    expect(d.progressPhase).toBe("done");

    const f = byId.get(failed.id)!;
    expect([f.progress, f.etaSec, f.progressPhase, f.queuePosition, f.startsInSec, f.ranSec]).toEqual([null, null, null, null, null, null]);
  });

  test("broadcastProgress pushes one global job_progress message with the running job", () => {
    const project = repo.upsertProject({ name: "demo2", path: "/tmp/jarvis-progress-demo2" });
    const job = repo.createJob({ projectId: project.id, title: "live", prompt: "p", permissionMode: "bypassPermissions" });
    const t0 = Date.now() - 30_000;
    repo.updateJob(job.id, { status: "running", startedAt: t0 });
    let seq = 0;
    for (const [type, payload, at] of [
      ["status", { status: "running" }, t0],
      ["notification", { kind: "turn_start", text: "go", resume: false }, t0 + 500],
      ["tool_use", { id: "a", name: "Read", input: { file_path: "/x/a.ts" }, parentToolUseId: null }, t0 + 2000],
    ] as [JobEvent["type"], unknown, number][]) {
      const ev: JobEvent = { seq: ++seq, jobId: job.id, type, payload, at };
      repo.insertJobEvent(ev);
      tracker.ingestJobEvent(ev);
    }

    const sent: string[] = [];
    const conn = hub.add({ send: (data: string) => sent.push(data) } as never);
    hub.setGlobal(conn);
    try {
      tracker.broadcastProgress();
    } finally {
      hub.remove(conn);
    }
    expect(sent).toHaveLength(1);
    const msg = JSON.parse(sent[0]!) as { type: string; event: { kind: string; data: { items: { jobId: string; progress: unknown }[] } } };
    expect(msg.type).toBe("global");
    expect(msg.event.kind).toBe("job_progress");
    const item = msg.event.data.items.find((i) => i.jobId === job.id);
    expect(typeof item?.progress).toBe("number");
  });
});
