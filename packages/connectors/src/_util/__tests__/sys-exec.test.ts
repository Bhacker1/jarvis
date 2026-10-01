import { describe, expect, test } from "bun:test";
import { capText, describeRun, runCmd, which } from "../sys-exec";

describe("capText", () => {
  test("returns short text untouched", () => {
    expect(capText("hello", 100)).toBe("hello");
  });
  test("keeps head and tail with an omission marker", () => {
    const text = "A".repeat(500) + "B".repeat(500);
    const out = capText(text, 200);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out.startsWith("A")).toBe(true);
    expect(out.endsWith("B")).toBe(true);
    expect(out).toContain("chars omitted");
  });
  test("very small caps just slice", () => {
    expect(capText("abcdefghij", 5)).toBe("abcde");
  });
  test("non-string → empty", () => {
    expect(capText(undefined as unknown as string)).toBe("");
  });
});

describe("runCmd (local, no network)", () => {
  test("captures stdout and exit code", async () => {
    const r = await runCmd(["/bin/echo", "hi there"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe("hi there");
    expect(r.timedOut).toBe(false);
  });
  test("non-zero exit and stderr are returned, not thrown", async () => {
    const r = await runCmd(["/bin/sh", "-c", "echo oops >&2; exit 3"]);
    expect(r.exitCode).toBe(3);
    expect(r.stderr.trim()).toBe("oops");
  });
  test("times out and kills", async () => {
    const r = await runCmd(["/bin/sleep", "5"], { timeoutMs: 200 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).not.toBe(0);
  });
  test("caps output bytes", async () => {
    const r = await runCmd(["/bin/sh", "-c", "yes | head -c 200000"], { maxBytes: 4096 });
    expect(r.truncated).toBe(true);
    expect(r.stdout.length).toBeLessThanOrEqual(4096);
  });
  test("stdin is forwarded", async () => {
    const r = await runCmd(["/bin/cat"], { stdin: "from stdin" });
    expect(r.stdout).toBe("from stdin");
  });
  test("missing binary throws SpawnError", async () => {
    await expect(runCmd(["/definitely/not/here"])).rejects.toThrow();
  });
  test("describeRun summarises", async () => {
    const r = await runCmd(["/bin/echo", "x"]);
    expect(describeRun(r)).toMatch(/\[exit 0, \d+ ms\]\nx/);
  });
});

describe("which", () => {
  test("finds system binaries and rejects garbage", () => {
    expect(which("ls")).toMatch(/\/ls$/);
    expect(which("/bin/ls")).toBe("/bin/ls");
    expect(which("definitely-not-a-binary-xyz")).toBeNull();
    expect(which("")).toBeNull();
  });
});
