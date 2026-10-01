import { describe, expect, test } from "bun:test";
import { errorMessage, fanOut } from "../broadcast";

describe("fanOut", () => {
  test("delivers to every channel and reports successes", async () => {
    const calls: string[] = [];
    const res = await fanOut(["web", "push", "telegram"], async (id) => void calls.push(id));
    expect(calls.sort()).toEqual(["push", "telegram", "web"]);
    expect(res).toEqual({ delivered: ["web", "push", "telegram"], failed: [] });
  });

  test("one failing channel does not block or fail the others", async () => {
    const res = await fanOut(["web", "broken", "push", "throws-sync"], (id) => {
      if (id === "broken") return Promise.reject(new Error("channel down"));
      if (id === "throws-sync") throw new Error("boom");
      return Promise.resolve();
    });
    expect(res.delivered).toEqual(["web", "push"]);
    expect(res.failed).toEqual([
      { channel: "broken", error: "channel down" },
      { channel: "throws-sync", error: "boom" },
    ]);
  });

  test("deduplicates and trims ids; empty input is a no-op", async () => {
    const calls: string[] = [];
    const res = await fanOut(["web", " web ", "", "push"], async (id) => void calls.push(id));
    expect(calls).toEqual(["web", "push"]);
    expect(res.delivered).toEqual(["web", "push"]);
    expect(await fanOut([], async () => {})).toEqual({ delivered: [], failed: [] });
  });

  test("a hanging channel is reported as failed after the timeout", async () => {
    const res = await fanOut(["slow", "fast"], (id) => (id === "slow" ? new Promise<void>(() => {}) : Promise.resolve()), { timeoutMs: 20 });
    expect(res.delivered).toEqual(["fast"]);
    expect(res.failed[0]!.channel).toBe("slow");
    expect(res.failed[0]!.error).toMatch(/timed out/);
  });

  test("errorMessage handles non-Error rejections", () => {
    expect(errorMessage("nope")).toBe("nope");
    expect(errorMessage({ code: 7 })).toBe('{"code":7}');
    expect(errorMessage(new Error("x"))).toBe("x");
  });
});
