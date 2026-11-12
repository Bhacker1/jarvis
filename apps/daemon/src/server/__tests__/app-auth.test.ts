// The real Hono app against an in-memory DB: protocol-run tokens are scoped to
// POST /api/tools/call while their run is "running" (plus read-only GETs), and the
// UI cookie is withheld from tailnet logins outside JARVIS_ALLOWED_TAILNET_USERS.
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = `${process.env.TMPDIR || "/tmp"}/jarvis-test-app-auth-${process.pid}`;
fs.mkdirSync(process.env.JARVIS_DATA_DIR, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const mk2 = await import("../../db/repo-mk2");
const { app } = await import("../app");
const { INTERNAL_HEADER, getInternalToken, sign } = await import("../../core/internal-token");
const { TAILSCALE_USER_HEADER, UI_COOKIE } = await import("../../core/ui-auth");

afterAll(() => {
  delete process.env.JARVIS_ALLOWED_TAILNET_USERS;
  fs.rmSync(process.env.JARVIS_DATA_DIR!, { recursive: true, force: true });
});

const HOST = "127.0.0.1:4321";
const send = (path: string, method: string, headers: Record<string, string>, body?: unknown) =>
  app.request(path, {
    method,
    headers: { host: HOST, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe("protocol-run token scope (real routes)", () => {
  const p = mk2.createProtocol({
    name: "scope test",
    goal: "x",
    definition: { kind: "script", source: "console.log(1)" },
    trigger: { type: "manual" },
    policy: "auto",
    status: "active",
  } as Parameters<typeof mk2.createProtocol>[0]);
  const runRow = mk2.createProtocolRun({ protocolId: p.id, trigger: "manual" });
  mk2.startProtocolRun(runRow.id);
  const runAuth = { [INTERNAL_HEADER]: sign(runRow.id) };

  test("403 on approval resolve and on tool policy change", async () => {
    expect((await send("/api/approvals/AB12/resolve", "POST", runAuth, { decision: "approve" })).status).toBe(403);
    expect((await send("/api/tools/run_command/policy", "PUT", runAuth, { policy: "auto" })).status).toBe(403);
    expect((await send("/api/settings", "PUT", runAuth, { telegram: { voiceOnly: true } })).status).toBe(403);
  });

  test("tools/call passes the gate while running, 403 after the run ends", async () => {
    const live = await send("/api/tools/call", "POST", runAuth, { name: "noop", input: {} });
    // Past the auth gate (the tool registry is not booted in this test, so 503/404 rather than 200).
    expect([401, 403]).not.toContain(live.status);
    mk2.finishProtocolRun(runRow.id, { status: "succeeded", outputText: "done" });
    expect((await send("/api/tools/call", "POST", runAuth, { name: "noop", input: {} })).status).toBe(403);
  });

  test("owner auth is unaffected: boot token / UI cookie are not scoped", async () => {
    const res = await send("/api/approvals/AB12/resolve", "POST", { [INTERNAL_HEADER]: getInternalToken() }, { decision: "approve" });
    expect(res.status).toBe(404); // reached the route: no such approval
    const cookie = (await app.request("/", { headers: { host: HOST } })).headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`${UI_COOKIE}=`);
    const viaCookie = await send("/api/approvals/AB12/resolve", "POST", { cookie: cookie.split(";")[0]!, origin: `http://${HOST}` }, { decision: "approve" });
    expect(viaCookie.status).toBe(404);
  });
});

describe("UI cookie vs JARVIS_ALLOWED_TAILNET_USERS", () => {
  const TS = "mac.tailnet.ts.net";
  const page = (headers: Record<string, string>) => app.request("/", { headers });

  test("unset: tailnet and localhost requests get the cookie", async () => {
    delete process.env.JARVIS_ALLOWED_TAILNET_USERS;
    const r = await page({ host: TS, [TAILSCALE_USER_HEADER]: "anyone@example.com" });
    expect(r.status).toBe(200);
    expect(r.headers.get("set-cookie")).toContain(`${UI_COOKIE}=`);
  });

  test("set: listed login gets the cookie, other login 403 without it, localhost unchanged", async () => {
    process.env.JARVIS_ALLOWED_TAILNET_USERS = "beni@example.com";
    try {
      const ok = await page({ host: TS, [TAILSCALE_USER_HEADER]: "Beni@example.com" });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("set-cookie")).toContain(`${UI_COOKIE}=`);

      const denied = await page({ host: TS, [TAILSCALE_USER_HEADER]: "mallory@example.com" });
      expect(denied.status).toBe(403);
      expect(denied.headers.get("set-cookie")).toBeNull();

      const local = await page({ host: HOST });
      expect(local.status).toBe(200);
      expect(local.headers.get("set-cookie")).toContain(`${UI_COOKIE}=`);
    } finally {
      delete process.env.JARVIS_ALLOWED_TAILNET_USERS;
    }
  });
});
