// Browser-facing gate for /api and /ws: Host allowlist, Origin check, UI token.
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { INTERNAL_HEADER, getInternalToken } from "../internal-token";
import { UI_COOKIE, UI_HEADER, getUiToken, isAllowedHost, isAllowedOrigin, uiAuth, uiCookieHeader } from "../ui-auth";

const app = new Hono();
app.use("/api/*", uiAuth);
app.get("/api/ping", (c) => c.json({ ok: true }));
app.post("/api/ping", (c) => c.json({ ok: true }));

const req = (headers: Record<string, string>, method = "GET") =>
  app.request("/api/ping", { method, headers: { host: "127.0.0.1:4321", ...headers } });

describe("ui-auth", () => {
  test("host allowlist: loopback/private/tailnet yes, public names no", () => {
    for (const h of ["127.0.0.1:4321", "localhost:4321", "[::1]:4321", "192.168.1.5:4321", "100.101.102.103", "mac.tailnet.ts.net", "mac.local"]) {
      expect(isAllowedHost(h)).toBe(true);
    }
    for (const h of ["evil.example", "evil.example:4321", "8.8.8.8", "", undefined]) expect(isAllowedHost(h)).toBe(false);
  });

  test("origin: same-origin, forwarded host and *.ts.net via loopback pass; foreign fails", () => {
    expect(isAllowedOrigin("http://127.0.0.1:4321", "127.0.0.1:4321")).toBe(true);
    expect(isAllowedOrigin("https://mac.tailnet.ts.net", "mac.tailnet.ts.net")).toBe(true);
    expect(isAllowedOrigin("https://mac.tailnet.ts.net", "127.0.0.1:4321")).toBe(true);
    expect(isAllowedOrigin("https://ui.example", "127.0.0.1:4321", "ui.example")).toBe(true);
    expect(isAllowedOrigin("http://evil.example", "127.0.0.1:4321")).toBe(false);
    expect(isAllowedOrigin("http://127.0.0.1:9999", "127.0.0.1:4321")).toBe(false);
    expect(isAllowedOrigin("null", "127.0.0.1:4321")).toBe(false);
    expect(isAllowedOrigin("file://", "127.0.0.1:4321")).toBe(false);
  });

  test("no credential → 401; UI cookie, UI header or internal token → 200", async () => {
    expect((await req({})).status).toBe(401);
    expect((await req({ cookie: `${UI_COOKIE}=${getUiToken()}` })).status).toBe(200);
    expect((await req({ cookie: `${UI_COOKIE}=${getUiToken()}`, origin: "http://127.0.0.1:4321" }, "POST")).status).toBe(200);
    expect((await req({ [UI_HEADER]: getUiToken() })).status).toBe(200);
    expect((await req({ [INTERNAL_HEADER]: getInternalToken() })).status).toBe(200);
    expect((await req({ cookie: `${UI_COOKIE}=wrong-token-wrong-token-wrong-token` })).status).toBe(401);
    expect(uiCookieHeader()).toContain("HttpOnly");
    expect(uiCookieHeader()).toContain("SameSite=Strict");
  });

  test("foreign Origin / cross-site / rebound Host are refused even with the cookie", async () => {
    const cookie = `${UI_COOKIE}=${getUiToken()}`;
    expect((await req({ cookie, origin: "http://evil.example" }, "POST")).status).toBe(403);
    expect((await req({ cookie, "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await req({ cookie, host: "evil.example" })).status).toBe(403);
    // Even an internal token does not rescue a cross-origin browser request.
    expect((await req({ [INTERNAL_HEADER]: getInternalToken(), origin: "http://evil.example" }, "POST")).status).toBe(403);
  });

  test("JARVIS_ALLOWED_ORIGINS opts a dev origin in without the cookie", async () => {
    process.env.JARVIS_ALLOWED_ORIGINS = "http://localhost:3000";
    try {
      expect((await req({ origin: "http://localhost:3000" }, "POST")).status).toBe(200);
      expect((await req({ origin: "http://localhost:3001" }, "POST")).status).toBe(403);
    } finally {
      delete process.env.JARVIS_ALLOWED_ORIGINS;
    }
  });
});
