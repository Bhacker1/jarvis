import { describe, expect, test } from "bun:test";
import type { Job, JobProgressUpdate } from "@jarvis/shared";
import { applyProgress, formatRan, jobProgressView, ordinal } from "../job-progress";

const base: Job = {
  id: "j1",
  projectId: "p1",
  title: "Add dark mode",
  prompt: "…",
  status: "running",
  createdAt: 0,
} as Job;
const job = (o: Partial<Job>): Job => ({ ...base, ...o });

describe("jobProgressView", () => {
  test("running with an ETA", () => {
    expect(jobProgressView(job({ progress: 42, etaSec: 360 }))).toEqual({
      tone: "running",
      pct: 42,
      live: true,
      label: "~6 min left · 42%",
    });
  });

  test("running without an ETA shows just the percent", () => {
    expect(jobProgressView(job({ progress: 8, etaSec: null }))?.label).toBe("8%");
  });

  test("running at 95% or more is finishing up", () => {
    expect(jobProgressView(job({ progress: 96, etaSec: 30 }))?.label).toBe("Finishing up…");
  });

  test("a running job is never shown as 100%", () => {
    const v = jobProgressView(job({ progress: 100, etaSec: 0 }));
    expect(v?.pct).toBe(97);
    expect(v?.label).toBe("Finishing up…");
  });

  test("running with no progress (old daemon or unknown) renders nothing", () => {
    expect(jobProgressView(job({}))).toBeNull();
    expect(jobProgressView(job({ progress: null, etaSec: 300 }))).toBeNull();
  });

  test("queued with place in line and start estimate", () => {
    expect(jobProgressView(job({ status: "queued", queuePosition: 2, startsInSec: 600 }))).toEqual({
      tone: "queued",
      pct: 0,
      live: false,
      label: "Queued · 2nd in line · starts in ~10 min",
    });
    expect(jobProgressView(job({ status: "queued", queuePosition: 1, startsInSec: 20 }))?.label).toBe(
      "Queued · 1st in line · starting soon",
    );
    expect(jobProgressView(job({ status: "queued" }))).toBeNull();
  });

  test("succeeded uses ranSec, else started/finished", () => {
    expect(jobProgressView(job({ status: "succeeded", ranSec: 840 }))).toEqual({
      tone: "done",
      pct: 100,
      live: false,
      label: "Done in 14 min",
    });
    expect(jobProgressView(job({ status: "succeeded", startedAt: 1_000, finishedAt: 41_000 }))?.label).toBe("Done in 40 s");
    expect(jobProgressView(job({ status: "succeeded" }))).toBeNull();
  });

  test("failed renders nothing", () => {
    expect(jobProgressView(job({ status: "failed", progress: 50, ranSec: 100 }))).toBeNull();
  });
});

describe("applyProgress", () => {
  const item = (o: Partial<JobProgressUpdate>): JobProgressUpdate => ({
    jobId: "j1",
    progress: 42,
    etaSec: 360,
    progressPhase: "editing",
    queuePosition: null,
    startsInSec: null,
    ranSec: null,
    ...o,
  });
  const j = job({ progress: 42, etaSec: 360, progressPhase: "editing", queuePosition: null, startsInSec: null, ranSec: null });

  test("returns the same object when nothing changes or there is no entry", () => {
    expect(applyProgress(j, [item({})])).toBe(j);
    expect(applyProgress(j, [item({ jobId: "other", progress: 90 })])).toBe(j);
    expect(applyProgress(j, undefined)).toBe(j);
  });

  test("returns a patched copy when a value changes", () => {
    const next = applyProgress(j, [item({ progress: 47, etaSec: 300 })]);
    expect(next).not.toBe(j);
    expect(next.progress).toBe(47);
    expect(next.etaSec).toBe(300);
    expect(next.title).toBe(j.title);
    expect(j.progress).toBe(42);
  });
});

test("ordinal", () => {
  expect([1, 2, 3, 4, 11, 12, 13, 21, 22].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd"]);
});

test("formatRan", () => {
  expect([40, 840, 3900, 7200].map(formatRan)).toEqual(["40 s", "14 min", "1 h 5 min", "2 h"]);
});
