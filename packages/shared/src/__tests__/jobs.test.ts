import { describe, expect, test } from "bun:test";
import { Job, formatEta } from "../jobs";

describe("formatEta", () => {
  test.each([
    [20, "<1 min"],
    [50, "~1 min"],
    [360, "~6 min"],
    [575, "~10 min"],
    [745, "~10 min"],
    [800, "~15 min"],
    [3540, "~1 h"],
    [4800, "~1 h 20 min"],
  ])("%p sec -> %p", (sec, want) => {
    expect(formatEta(sec)).toBe(want);
  });

  test("non-finite or negative input reads as zero", () => {
    expect(formatEta(-30)).toBe("<1 min");
    expect(formatEta(Number.NaN)).toBe("<1 min");
    expect(formatEta(Number.POSITIVE_INFINITY)).toBe("<1 min");
  });
});

describe("Job progress fields", () => {
  test("are optional and nullable", () => {
    const base = { id: "j", projectId: "p", title: "t", prompt: "x", status: "queued", permissionMode: "default", createdAt: 1 };
    expect(Job.safeParse(base).success).toBe(true);
    expect(Job.safeParse({ ...base, progress: null, etaSec: 60, progressPhase: "editing", queuePosition: 2 }).success).toBe(true);
    expect(Job.safeParse({ ...base, progressPhase: "bogus" }).success).toBe(false);
  });
});
