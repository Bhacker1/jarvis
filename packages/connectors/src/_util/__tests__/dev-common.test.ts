import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capList, clampInt, parseJsonSafe, resolveShellWrapper, runCmdDeadline, settingStringList, shortHash } from "../dev-common";

describe("dev-common helpers", () => {
  test("clampInt / parseJsonSafe / capList / shortHash", () => {
    expect(clampInt(undefined, 20, 1, 100)).toBe(20);
    expect(clampInt("500", 20, 1, 100)).toBe(100);
    expect(clampInt(3.9, 20, 1, 100)).toBe(3);
    expect(parseJsonSafe("{bad")).toBeUndefined();
    expect(parseJsonSafe<{ a: number }>('{"a":1}')).toEqual({ a: 1 });
    expect(capList([1, 2, 3], 2)).toEqual({ items: [1, 2], truncated: 1 });
    expect(shortHash("a")).toHaveLength(8);
    expect(shortHash("a")).not.toBe(shortHash("b"));
  });
  test("settingStringList accepts arrays and separated strings", () => {
    const ctx = { getSecret: () => null, getSetting: <T,>(k: string, f: T) => (k === "arr" ? (["~/a", " ~/b "] as unknown as T) : k === "str" ? ("x, y\nz" as unknown as T) : f), setSetting() {}, dataDir: "/tmp", emit() {}, log() {}, setInterval: () => () => {} };
    expect(settingStringList(ctx, "arr")).toEqual(["~/a", "~/b"]);
    expect(settingStringList(ctx, "str")).toEqual(["x", "y", "z"]);
    expect(settingStringList(ctx, "none")).toEqual([]);
  });
});

describe("resolveShellWrapper", () => {
  test("unwraps a #!/bin/sh exec wrapper and leaves real binaries alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "wrap-"));
    try {
      const wrapper = join(dir, "tool");
      writeFileSync(wrapper, '#!/bin/sh\n/bin/echo "$@"\n');
      chmodSync(wrapper, 0o755);
      expect(resolveShellWrapper(wrapper)).toBe("/bin/echo");
      const multi = join(dir, "multi");
      writeFileSync(multi, '#!/bin/sh\nexport X=1\n/bin/echo "$@"\n');
      expect(resolveShellWrapper(multi)).toBe(multi);
      expect(resolveShellWrapper("/bin/echo")).toBe("/bin/echo");
      expect(resolveShellWrapper(null)).toBeNull();
      expect(resolveShellWrapper(join(dir, "missing"))).toBe(join(dir, "missing"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runCmdDeadline", () => {
  test("returns normally for a quick command", async () => {
    const r = await runCmdDeadline(["/bin/echo", "hi"], { timeoutMs: 2000 });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe("hi");
    expect(r.timedOut).toBe(false);
  });
  test("resolves even when a grandchild keeps the stdout pipe open", async () => {
    // sh spawns a background sleep that inherits stdout, then waits; killing sh leaves
    // the sleep holding the pipe — plain runCmd would hang here.
    const started = Date.now();
    const r = await runCmdDeadline(["/bin/sh", "-c", "sleep 30 & wait"], { timeoutMs: 300 }, 500);
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBe(-1);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.stderr).toContain("deadline");
  }, 10_000);
});
