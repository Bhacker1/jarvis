import { describe, expect, test } from "bun:test";
import { parseDateInput } from "../sys-dates";

describe("parseDateInput", () => {
  const now = new Date(2026, 9, 1, 8, 30); // Oct 1 2026 08:30 local
  test("relative words", () => {
    expect(parseDateInput("tomorrow 9:00", now)!.getTime()).toBe(new Date(2026, 9, 2, 9, 0).getTime());
    expect(parseDateInput("today at 5pm", now)!.getTime()).toBe(new Date(2026, 9, 1, 17, 0).getTime());
    expect(parseDateInput("tomorrow", now)!.getTime()).toBe(new Date(2026, 9, 2, 0, 0).getTime());
    expect(parseDateInput("today 12am", now)!.getHours()).toBe(0);
  });
  test("local forms", () => {
    expect(parseDateInput("2026-10-03 14:05")!.getTime()).toBe(new Date(2026, 9, 3, 14, 5).getTime());
    expect(parseDateInput("2026-10-03")!.getTime()).toBe(new Date(2026, 9, 3).getTime());
  });
  test("ISO with zone", () => {
    expect(parseDateInput("2026-10-03T12:00:00Z")!.toISOString()).toBe("2026-10-03T12:00:00.000Z");
  });
  test("garbage", () => {
    expect(parseDateInput("whenever")).toBeNull();
    expect(parseDateInput("")).toBeNull();
  });
});
