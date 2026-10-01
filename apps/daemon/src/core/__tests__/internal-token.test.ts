import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { INTERNAL_HEADER, getInternalToken, internalOnly, requireInternal, sign, verify, internalEnvFor } from "../internal-token";

describe("internal-token", () => {
  test("sign/verify round-trips a run id and rejects tampering", () => {
    const t = sign("run-123");
    expect(t.startsWith("jrt.")).toBe(true);
    expect(verify(t)).toEqual({ runId: "run-123", expiresAt: null });
    expect(verify(t.slice(0, -1) + (t.endsWith("A") ? "B" : "A"))).toBeNull();
    expect(verify("jrt.x.0.sig")).toBeNull();
    expect(verify("")).toBeNull();
    expect(verify(null)).toBeNull();
    expect(() => sign("")).toThrow();
  });

  test("expiry is honoured", () => {
    const live = sign("r", 60_000);
    expect(verify(live)?.runId).toBe("r");
    expect(verify(live)?.expiresAt).toBeGreaterThan(Date.now());
    const dead = sign("r", -1000);
    // ttl ≤ 0 means "no expiry"
    expect(verify(dead)?.expiresAt).toBeNull();
  });

  test("boot token is per-process and distinct from run tokens", () => {
    expect(getInternalToken().length).toBeGreaterThan(30);
    expect(verify(getInternalToken())).toBeNull();
    const env = internalEnvFor({ apiBase: "http://127.0.0.1:4321" });
    expect(env.JARVIS_TOKEN).toBe(getInternalToken());
    expect(verify(internalEnvFor({ apiBase: "x", runId: "abc" }).JARVIS_TOKEN)?.runId).toBe("abc");
  });

  test("Hono helpers: header or bearer; middleware 401s without a token", async () => {
    const app = new Hono();
    app.get("/who", (c) => c.json(requireInternal(c)));
    app.get("/locked", internalOnly, (c) => c.json({ ok: true, auth: c.get("internalAuth" as never) }));

    const none = await app.request("/who");
    expect(await none.json()).toBeNull();

    const boot = await app.request("/who", { headers: { [INTERNAL_HEADER]: getInternalToken() } });
    expect(await boot.json()).toEqual({ kind: "boot" });

    const run = await app.request("/who", { headers: { Authorization: `Bearer ${sign("r9")}` } });
    expect(await run.json()).toEqual({ kind: "protocol", runId: "r9", expiresAt: null });

    const locked = await app.request("/locked");
    expect(locked.status).toBe(401);
    const opened = await app.request("/locked", { headers: { [INTERNAL_HEADER]: sign("r1") } });
    expect(opened.status).toBe(200);
    expect(((await opened.json()) as { auth: { runId: string } }).auth.runId).toBe("r1");
  });
});
