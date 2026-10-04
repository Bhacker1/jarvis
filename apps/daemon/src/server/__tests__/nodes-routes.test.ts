// `/api/nodes` routes + the `/node/ws` gate against an in-memory DB: mint (hash
// stored, plaintext returned once, install command exact), list, revoke, and
// nodeWsAuth refusing cookie-less/anonymous/Funnel requests while accepting a
// valid bearer token.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import { Hono } from "hono";
import { NODE_TOKENS_SETTING } from "@jarvis/shared";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = `${process.env.TMPDIR || "/tmp"}/jarvis-test-nodes-${process.pid}`;
fs.mkdirSync(process.env.JARVIS_DATA_DIR, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const repo = await import("../../db/repo");
const nodes = await import("../../nodes");
const { default: router, nodeWsAuth, hubUrlFromRequest, installCommand } = await import("../routes/nodes");
const { hashNodeToken } = await import("../../nodes/tokens");

const app = new Hono();
app.route("/api/nodes", router);
app.get("/node/ws", nodeWsAuth, (c) => c.text("upgrade-ok"));

const json = (body: unknown, headers: Record<string, string> = {}) => ({ method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", host: "127.0.0.1:4395", ...headers } });

beforeAll(async () => {
  await nodes.startNodes();
});
afterAll(async () => {
  await nodes.stopNodes();
  fs.rmSync(process.env.JARVIS_DATA_DIR!, { recursive: true, force: true });
});

describe("helpers", () => {
  test("hubUrlFromRequest picks ws/wss from proxy headers and tailnet hosts", () => {
    expect(hubUrlFromRequest({ host: "127.0.0.1:4395" })).toBe("ws://127.0.0.1:4395");
    expect(hubUrlFromRequest({ host: "127.0.0.1:4321", forwardedHost: "hub.tail1234.ts.net", forwardedProto: "https" })).toBe("wss://hub.tail1234.ts.net");
    expect(hubUrlFromRequest({ host: "hub.tail1234.ts.net" })).toBe("wss://hub.tail1234.ts.net");
    expect(hubUrlFromRequest({ host: "10.0.0.5:4321", forwardedProto: "http" })).toBe("ws://10.0.0.5:4321");
  });
  test("installCommand is the exact launchd script invocation", () => {
    expect(installCommand("wss://hub.ts.net", "jnt_abc", "macbook")).toBe("bash scripts/install-node-launchd.sh --hub wss://hub.ts.net --token jnt_abc --name macbook");
  });
});

describe("tokens", () => {
  let token = "";
  let id = "";

  test("POST /tokens mints, returns the plaintext once and stores only its hash", async () => {
    const res = await app.request("/api/nodes/tokens", json({ name: "mactest" }));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { token: string; tokenInfo: { id: string; name: string; online: boolean }; install: string; hubUrl: string };
    token = body.token;
    id = body.tokenInfo.id;
    expect(token).toMatch(/^jnt_[A-Za-z0-9_-]{32,}$/);
    expect(body.tokenInfo).toMatchObject({ name: "mactest", online: false });
    expect(body.hubUrl).toBe("ws://127.0.0.1:4395");
    expect(body.install).toBe(`bash scripts/install-node-launchd.sh --hub ws://127.0.0.1:4395 --token ${token} --name mactest`);
    const stored = repo.getSetting<{ hash: string; name: string }[]>(NODE_TOKENS_SETTING, []);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.hash).toBe(hashNodeToken(token));
    expect(JSON.stringify(stored)).not.toContain(token);
  });

  test("duplicate names are 409, bad names 400", async () => {
    expect((await app.request("/api/nodes/tokens", json({ name: "mactest" }))).status).toBe(409);
    expect((await app.request("/api/nodes/tokens", json({ name: "Mac Test" }))).status).toBe(400);
    expect((await app.request("/api/nodes/tokens", json({}))).status).toBe(400);
  });

  test("GET / lists tokens (no hashes) and nodes (none yet)", async () => {
    const res = await app.request("/api/nodes", { headers: { host: "127.0.0.1:4395" } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { nodes: unknown[]; tokens: { id: string; name: string; online: boolean; lastUsedAt: number | null }[] };
    expect(body.nodes).toEqual([]);
    expect(body.tokens).toHaveLength(1);
    expect(body.tokens[0]).toMatchObject({ id, name: "mactest", online: false });
    expect(JSON.stringify(body)).not.toContain(hashNodeToken(token));
  });

  test("/node/ws requires a valid bearer token, not the UI cookie, and refuses Funnel ingress", async () => {
    const anon = await app.request("/node/ws", { headers: { host: "127.0.0.1:4395" } });
    expect(anon.status).toBe(401);
    const cookie = await app.request("/node/ws", { headers: { host: "127.0.0.1:4395", cookie: "jarvis_ui=whatever" } });
    expect(cookie.status).toBe(401);
    const bad = await app.request("/node/ws", { headers: { host: "127.0.0.1:4395", authorization: `Bearer ${token}x` } });
    expect(bad.status).toBe(401);
    const badHost = await app.request("/node/ws", { headers: { host: "evil.example.com", authorization: `Bearer ${token}` } });
    expect(badHost.status).toBe(403);
    const funnel = await app.request("/node/ws", { headers: { host: "hub.tail1234.ts.net", authorization: `Bearer ${token}` } });
    expect(funnel.status).toBe(403);
    const tailnet = await app.request("/node/ws", { headers: { host: "hub.tail1234.ts.net", "tailscale-user-login": "beni@example.com", authorization: `Bearer ${token}` } });
    expect(tailnet.status).toBe(200);
    const ok = await app.request("/node/ws", { headers: { host: "127.0.0.1:4395", authorization: `Bearer ${token}` } });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("upgrade-ok");
    // a successful auth stamps lastUsedAt
    const list = (await (await app.request("/api/nodes", { headers: { host: "127.0.0.1:4395" } })).json()) as { tokens: { lastUsedAt: number | null }[] };
    expect(list.tokens[0]!.lastUsedAt).not.toBeNull();
  });

  test("DELETE /tokens/:id revokes; the token stops working; unknown ids are 404", async () => {
    const res = await app.request(`/api/nodes/tokens/${id}`, { method: "DELETE", headers: { host: "127.0.0.1:4395" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, id, name: "mactest", disconnected: 0 });
    expect((await app.request(`/api/nodes/tokens/${id}`, { method: "DELETE", headers: { host: "127.0.0.1:4395" } })).status).toBe(404);
    const after = await app.request("/node/ws", { headers: { host: "127.0.0.1:4395", authorization: `Bearer ${token}` } });
    expect(after.status).toBe(401);
    expect(repo.getSetting(NODE_TOKENS_SETTING, [])).toEqual([]);
  });
});
