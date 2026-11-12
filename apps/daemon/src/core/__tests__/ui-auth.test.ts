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

// --- Funnel ingress guard (cloud hub; CLOUD-SPEC "Networking") -----------------------
import { TAILSCALE_USER_HEADER, checkIngress, funnelIngressGuard, isFunnelAllowedPath, isFunnelIngress } from "../ui-auth";

const site = new Hono();
site.use("*", funnelIngressGuard);
site.use("/api/*", uiAuth);
site.get("/", (c) => c.text("ui"));
site.get("/api/ping", (c) => c.json({ ok: true }));
site.post("/api/ping", (c) => c.json({ ok: true }));
site.post("/hooks/twilio/sms", (c) => c.json({ hook: true }));
site.get("/hooks/twilio/audio/:token", (c) => c.text("wav"));
const sreq = (path: string, headers: Record<string, string>, method = "GET") => site.request(path, { method, headers });

describe("ui-auth: Funnel ingress guard", () => {
  const TS = "hub.tailnet.ts.net";

  test("isFunnelIngress: *.ts.net host without Tailscale-User-Login is Funnel; with it, tailnet; other hosts never", () => {
    expect(isFunnelIngress(TS, null, null)).toBe(true);
    expect(isFunnelIngress(TS, null, "")).toBe(true);
    expect(isFunnelIngress(TS, null, "owner@github")).toBe(false);
    expect(isFunnelIngress("127.0.0.1:4321", TS, null)).toBe(true); // serve rewrote Host, forwarded host tells
    expect(isFunnelIngress("127.0.0.1:4321", null, null)).toBe(false);
    expect(isFunnelIngress("192.168.1.5:4321", null, null)).toBe(false);
    expect(isFunnelIngress(undefined, undefined, undefined)).toBe(false);
  });

  test("isFunnelAllowedPath: only /hooks/*", () => {
    expect(isFunnelAllowedPath("/hooks/twilio/sms")).toBe(true);
    expect(isFunnelAllowedPath("/hooks/")).toBe(true);
    expect(isFunnelAllowedPath("/hooks")).toBe(false);
    expect(isFunnelAllowedPath("/hooksy/x")).toBe(false);
    expect(isFunnelAllowedPath("/hooks/../api/system")).toBe(false);
    expect(isFunnelAllowedPath("/hooks/%2e%2e/api")).toBe(false);
    expect(isFunnelAllowedPath("/api/system")).toBe(false);
    expect(isFunnelAllowedPath("/")).toBe(false);
  });

  test("Funnel request: /hooks/* passes, everything else 403 even with a valid cookie", async () => {
    const cookie = `${UI_COOKIE}=${getUiToken()}`;
    expect((await sreq("/hooks/twilio/sms", { host: TS }, "POST")).status).toBe(200);
    expect((await sreq("/hooks/twilio/audio/abc.wav", { host: TS })).status).toBe(200);
    expect((await sreq("/", { host: TS })).status).toBe(403);
    expect((await sreq("/api/ping", { host: TS, cookie })).status).toBe(403);
    expect((await sreq("/api/ping", { host: TS, [UI_HEADER]: getUiToken() })).status).toBe(403);
    expect((await sreq("/api/ping", { host: TS, [INTERNAL_HEADER]: getInternalToken() })).status).toBe(403);
    // Host rewritten to loopback by the proxy but X-Forwarded-Host reveals the ts.net ingress.
    expect((await sreq("/api/ping", { host: "127.0.0.1:4321", "x-forwarded-host": TS, cookie })).status).toBe(403);
  });

  test("tailnet request (Tailscale-User-Login present) keeps all existing rules", async () => {
    const cookie = `${UI_COOKIE}=${getUiToken()}`;
    const id = { host: TS, [TAILSCALE_USER_HEADER]: "owner@github" };
    expect((await sreq("/", id)).status).toBe(200);
    expect((await sreq("/api/ping", id)).status).toBe(401); // still needs the UI token
    expect((await sreq("/api/ping", { ...id, cookie })).status).toBe(200);
    expect((await sreq("/api/ping", { ...id, cookie, origin: "http://evil.example" }, "POST")).status).toBe(403);
    expect((await sreq("/api/ping", { ...id, cookie, origin: `https://${TS}` }, "POST")).status).toBe(200);
  });

  test("loopback / LAN requests are untouched by the guard", async () => {
    const cookie = `${UI_COOKIE}=${getUiToken()}`;
    expect((await sreq("/", { host: "127.0.0.1:4321" })).status).toBe(200);
    expect((await sreq("/api/ping", { host: "127.0.0.1:4321", cookie })).status).toBe(200);
    expect((await sreq("/api/ping", { host: "192.168.1.5:4321", cookie })).status).toBe(200);
  });

  test("checkUiAuth itself refuses Funnel requests (defence in depth without the app-wide guard)", async () => {
    const cookie = `${UI_COOKIE}=${getUiToken()}`;
    expect((await req({ host: TS, cookie })).status).toBe(403);
    expect((await req({ host: TS, cookie, [TAILSCALE_USER_HEADER]: "owner@github" })).status).toBe(200);
    const app2 = new Hono();
    app2.get("/x", (c) => c.json(checkIngress(c)));
    const r = await (await app2.request("/x", { headers: { host: TS } })).json();
    expect(r.ok).toBe(false);
  });
});

// --- protocol-run token scope -----------------------------------------------------------
import { sign } from "../internal-token";
import { checkProtocolScope, isTailnetUserAllowed, setProtocolRunStatusLookup } from "../ui-auth";

describe("ui-auth: protocol-run tokens are scoped", () => {
  const scoped = new Hono();
  scoped.use("/api/*", uiAuth);
  scoped.use("/ws", uiAuth);
  scoped.post("/api/tools/call", (c) => c.json({ ok: true }));
  scoped.put("/api/tools/:name/policy", (c) => c.json({ ok: true }));
  scoped.post("/api/approvals/:id/resolve", (c) => c.json({ ok: true }));
  scoped.put("/api/settings", (c) => c.json({ ok: true }));
  scoped.get("/api/approvals", (c) => c.json({ ok: true }));
  scoped.get("/ws", (c) => c.text("ws"));
  const statuses = new Map<string, string>([["run-live", "running"], ["run-done", "succeeded"]]);
  setProtocolRunStatusLookup((id) => statuses.get(id) ?? null);
  const call = (path: string, method: string, headers: Record<string, string>) =>
    scoped.request(path, { method, headers: { host: "127.0.0.1:4321", "content-type": "application/json", ...headers }, ...(method === "GET" ? {} : { body: "{}" }) });
  const run = (id: string) => ({ [INTERNAL_HEADER]: sign(id) });

  test("run token: 403 on approval resolve, tool policy change and settings", async () => {
    expect((await call("/api/approvals/AB12/resolve", "POST", run("run-live"))).status).toBe(403);
    expect((await call("/api/tools/run_command/policy", "PUT", run("run-live"))).status).toBe(403);
    expect((await call("/api/settings", "PUT", run("run-live"))).status).toBe(403);
    expect((await call("/ws", "GET", run("run-live"))).status).toBe(403);
  });

  test("run token: tools/call only while running; read-only GETs allowed", async () => {
    expect((await call("/api/tools/call", "POST", run("run-live"))).status).toBe(200);
    expect((await call("/api/approvals", "GET", run("run-live"))).status).toBe(200);
    statuses.set("run-live", "succeeded");
    try {
      expect((await call("/api/tools/call", "POST", run("run-live"))).status).toBe(403);
    } finally {
      statuses.set("run-live", "running");
    }
    expect((await call("/api/tools/call", "POST", run("run-done"))).status).toBe(403);
    expect((await call("/api/tools/call", "POST", run("run-unknown"))).status).toBe(403);
  });

  test("no lookup registered → tools/call fails closed", () => {
    setProtocolRunStatusLookup(null);
    try {
      expect(checkProtocolScope("POST", "/api/tools/call", "run-live").ok).toBe(false);
      expect(checkProtocolScope("GET", "/api/tools", "run-live").ok).toBe(true);
    } finally {
      setProtocolRunStatusLookup((id) => statuses.get(id) ?? null);
    }
  });

  test("boot token and UI cookie are unaffected", async () => {
    const cookie = `${UI_COOKIE}=${getUiToken()}`;
    const owners: Record<string, string>[] = [{ [INTERNAL_HEADER]: getInternalToken() }, { cookie, origin: "http://127.0.0.1:4321" }];
    for (const h of owners) {
      expect((await call("/api/approvals/AB12/resolve", "POST", h)).status).toBe(200);
      expect((await call("/api/tools/run_command/policy", "PUT", h)).status).toBe(200);
      expect((await call("/api/tools/call", "POST", h)).status).toBe(200);
    }
  });
});

describe("ui-auth: JARVIS_ALLOWED_TAILNET_USERS", () => {
  const TS_HOST = "mac.tailnet.ts.net";
  const cookie = `${UI_COOKIE}=${getUiToken()}`;
  test("isTailnetUserAllowed: unset allows all; set allows listed (case-insensitive) and header-less", () => {
    delete process.env.JARVIS_ALLOWED_TAILNET_USERS;
    expect(isTailnetUserAllowed("anyone@example.com")).toBe(true);
    process.env.JARVIS_ALLOWED_TAILNET_USERS = "beni@example.com, Other@Example.com";
    try {
      expect(isTailnetUserAllowed("beni@example.com")).toBe(true);
      expect(isTailnetUserAllowed("other@example.com")).toBe(true);
      expect(isTailnetUserAllowed("mallory@example.com")).toBe(false);
      expect(isTailnetUserAllowed(undefined)).toBe(true);
    } finally {
      delete process.env.JARVIS_ALLOWED_TAILNET_USERS;
    }
  });

  test("/api refuses a tailnet login outside the list even with the cookie", async () => {
    process.env.JARVIS_ALLOWED_TAILNET_USERS = "beni@example.com";
    try {
      expect((await req({ cookie, host: TS_HOST, [TAILSCALE_USER_HEADER]: "mallory@example.com" })).status).toBe(403);
      expect((await req({ cookie, host: TS_HOST, [TAILSCALE_USER_HEADER]: "beni@example.com" })).status).toBe(200);
      expect((await req({ cookie })).status).toBe(200); // plain localhost
    } finally {
      delete process.env.JARVIS_ALLOWED_TAILNET_USERS;
    }
    expect((await req({ cookie, host: TS_HOST, [TAILSCALE_USER_HEADER]: "mallory@example.com" })).status).toBe(200);
  });
});
