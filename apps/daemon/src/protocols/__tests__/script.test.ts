// Script protocols: lib + dir generation in a tmp dataDir, env scoping, and a
// real `bun run` subprocess (echo env / timeout / cancel).
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

process.env.JARVIS_DB_PATH = ":memory:";
const DATA = `${process.env.TMPDIR || "/tmp"}/jarvis-test-protocols-script-${process.pid}`;
process.env.JARVIS_DATA_DIR = DATA;
fs.mkdirSync(DATA, { recursive: true });

const script = await import("../script");
const { verify } = await import("../../core/internal-token");

afterAll(() => {
  fs.rmSync(DATA, { recursive: true, force: true });
});

describe("script dir + lib generation", () => {
  test("writeScriptLib writes _lib/jarvis.ts once and is idempotent", () => {
    const file = script.writeScriptLib(DATA);
    expect(file).toBe(path.join(DATA, "protocols", "_lib", "jarvis.ts"));
    const src = fs.readFileSync(file, "utf8");
    expect(src).toContain("export async function callTool");
    expect(src).toContain("X-Jarvis-Internal");
    expect(src).toContain("/api/tools/call");
    const mtime = fs.statSync(file).mtimeMs;
    script.writeScriptLib(DATA);
    expect(fs.statSync(file).mtimeMs).toBe(mtime);
  });

  test("prepareScriptDir writes index.ts under protocols/<id> and sanitises the id", () => {
    const { dir, file } = script.prepareScriptDir("abc-123", "console.log('hi')", DATA);
    expect(dir).toBe(path.join(DATA, "protocols", "abc-123"));
    expect(fs.readFileSync(file, "utf8")).toBe("console.log('hi')");
    expect(fs.existsSync(path.join(DATA, "protocols", "_lib", "jarvis.ts"))).toBe(true);
    const evil = script.protocolDir("../../etc", DATA);
    expect(evil.startsWith(path.join(DATA, "protocols"))).toBe(true);
    expect(evil).not.toContain("..");
    script.removeScriptDir("abc-123", DATA);
    expect(fs.existsSync(dir)).toBe(false);
  });

  test("scriptEnv is minimal and carries a run-scoped token (no daemon secrets)", () => {
    process.env.ANTHROPIC_API_KEY_TEST_LEAK = "should-not-leak";
    const env = script.scriptEnv({ runId: "run_1", protocolId: "p_1", event: { type: "x", data: { a: 1 } }, apiBase: "http://127.0.0.1:4399" });
    expect(env.JARVIS_API).toBe("http://127.0.0.1:4399");
    expect(env.JARVIS_RUN_ID).toBe("run_1");
    expect(env.JARVIS_PROTOCOL_ID).toBe("p_1");
    expect(JSON.parse(env.JARVIS_EVENT!)).toEqual({ type: "x", data: { a: 1 } });
    expect(env.PATH).toBeTruthy();
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY_TEST_LEAK");
    expect(verify(env.JARVIS_TOKEN)?.runId).toBe("run_1");
    delete process.env.ANTHROPIC_API_KEY_TEST_LEAK;
  });
});

describe("runScript subprocess", () => {
  test("captures stdout/stderr and exit code; env is what we passed", async () => {
    const { dir } = script.prepareScriptDir(
      "echo",
      [
        'import { env } from "../_lib/jarvis.ts";',
        "console.log('api=' + env.api + ' run=' + env.runId + ' ev=' + JSON.stringify(env.event));",
        "console.error('warned');",
        "process.exit(0);",
      ].join("\n"),
      DATA,
    );
    const env = script.scriptEnv({ runId: "run_echo", protocolId: "echo", event: { type: "t" }, apiBase: "http://127.0.0.1:1" });
    const res = await script.runScript({ dir, env, timeoutMs: 20_000 });
    expect(res.exitCode).toBe(0);
    expect(res.timedOut).toBe(false);
    expect(res.stdout.trim()).toBe('api=http://127.0.0.1:1 run=run_echo ev={"type":"t"}');
    expect(res.stderr.trim()).toBe("warned");
  }, 30_000);

  test("non-zero exit is reported", async () => {
    const { dir } = script.prepareScriptDir("boom", "console.error('bad'); process.exit(3);", DATA);
    const res = await script.runScript({ dir, env: script.scriptEnv({ runId: "r", protocolId: "boom", apiBase: "http://127.0.0.1:1" }), timeoutMs: 20_000 });
    expect(res.exitCode).toBe(3);
    expect(res.stderr).toContain("bad");
  }, 30_000);

  test("timeout kills the process", async () => {
    const { dir } = script.prepareScriptDir("sleepy", "console.log('start'); await Bun.sleep(20_000); console.log('never');", DATA);
    const res = await script.runScript({ dir, env: script.scriptEnv({ runId: "r", protocolId: "sleepy", apiBase: "http://127.0.0.1:1" }), timeoutMs: 1_000 });
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).not.toBe(0);
    expect(res.stdout).toContain("start");
    expect(res.stdout).not.toContain("never");
  }, 30_000);

  test("timeout kills grandchildren too and does not hang on an inherited stderr", async () => {
    const { dir } = script.prepareScriptDir("orphan", "Bun.spawn(['sleep', '23']); console.log('spawned'); await Bun.sleep(20_000);", DATA);
    const t0 = Date.now();
    const res = await script.runScript({ dir, env: script.scriptEnv({ runId: "r", protocolId: "orphan", apiBase: "http://127.0.0.1:1" }), timeoutMs: 1_000 });
    expect(res.timedOut).toBe(true);
    expect(res.stdout).toContain("spawned");
    expect(Date.now() - t0).toBeLessThan(8_000);
    await Bun.sleep(200);
    const left = Bun.spawnSync(["pgrep", "-f", "sleep 23"]);
    expect(left.stdout.toString().trim()).toBe("");
  }, 30_000);

  test("abort signal cancels", async () => {
    const { dir } = script.prepareScriptDir("cancel", "await Bun.sleep(20_000);", DATA);
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 300);
    const res = await script.runScript({ dir, env: script.scriptEnv({ runId: "r", protocolId: "cancel", apiBase: "http://127.0.0.1:1" }), timeoutMs: 20_000, signal: ctl.signal });
    expect(res.cancelled).toBe(true);
  }, 30_000);
});
