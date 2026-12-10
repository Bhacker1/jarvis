// Registry boot, ConnectorInfo assembly, setup/clear, trust, event sources,
// MCP CRUD + masking, and the HTTP routes — all on the in-memory DB.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
// `./_fixtures` must be the first project import: it pins the DB to :memory: before anything reaches db/client.
import { makeFakeConnector, mk2, repo, resetDb, secrets, toolCtx } from "./_fixtures";

const { bus } = await import("../../core/bus");
const connectors = await import("../index");
const connectorsRouter = (await import("../../server/routes/connectors")).default;
const mcpRouter = (await import("../../server/routes/mcp")).default;
const oauthRouter = (await import("../../server/routes/oauth")).default;

const fake = makeFakeConnector();
const other = makeFakeConnector({ id: "fake2", category: "web", withSource: false });
const SECRET_VALUE = "tok-SUPERSECRET-123456";

const app = new Hono();
app.route("/api/connectors", connectorsRouter);
app.route("/api/mcp", mcpRouter);
app.route("/oauth", oauthRouter);

async function json<T = any>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

beforeAll(async () => {
  resetDb();
  await connectors.startConnectors({ packageConnectors: [fake, other], siblingModules: false, mcp: true, statusRefreshMs: 0 });
  await connectors.awaitBootStatusPass();
});

afterAll(async () => {
  await connectors.stopConnectors();
});

beforeEach(() => {
  // keep registries, wipe MCP rows between tests
  for (const s of mk2.listMcpServers()) mk2.deleteMcpServer(s.id);
});

describe("boot", () => {
  test("registries hold package + host connectors and every tool (hidden included)", () => {
    const reg = connectors.getConnectorRegistry();
    const ids = reg.list().map((c) => c.id);
    for (const id of ["fake", "fake2", "tasks", "crm", "claude_code", "google", "apple_health", "school", "connectors_meta", "mcp_meta"]) expect(ids).toContain(id);
    const tools = connectors.getToolRegistry();
    expect(tools.has("fake_read")).toBe(true);
    expect(tools.has("fake_hidden")).toBe(true);
    expect(tools.list({ visibleOnly: true }).some((t) => t.name === "fake_hidden")).toBe(false);
    expect(tools.has("create_task")).toBe(true);
    expect(tools.has("list_mcp_servers")).toBe(true);
    expect(tools.get("create_task")!.connectorId).toBe("tasks");
  });

  test("stats getter publishes ready/total", async () => {
    const stats = connectors.connectorStats();
    expect(stats.total).toBe(connectors.getConnectorRegistry().size);
    expect(stats.ready).toBeGreaterThan(0); // tasks/crm/meta are always ready
    expect(stats.ready).toBeLessThan(stats.total); // fake/google need setup
  });

  test("startConnectors is idempotent", async () => {
    const before = connectors.getConnectorRegistry().size;
    await connectors.startConnectors();
    expect(connectors.getConnectorRegistry().size).toBe(before);
  });
});

describe("connector info + setup", () => {
  test("GET / lists infos; requirement configured flags never leak values", async () => {
    const res = await app.request("/api/connectors");
    expect(res.status).toBe(200);
    const body = await json<{ connectors: any[] }>(res);
    const f = body.connectors.find((c) => c.id === "fake");
    expect(f.state).toBe("needs_setup");
    expect(f.status.state).toBe("needs_setup");
    expect(f.missing).toEqual(["fake.token", "fake.workspace"]);
    expect(f.requirements.every((r: any) => r.configured === false)).toBe(true);
    expect(f.toolCount).toBe(3);
    expect(f.tools.find((t: any) => t.name === "fake_send").policy).toBe("ask");
    expect(f.eventSources).toEqual([{ id: "poll", description: "Fake poller.", running: false }]);
    expect(f.oauth).toBe(true);
    const text = JSON.stringify(body);
    expect(text).not.toContain(SECRET_VALUE);
  });

  test("GET /:id 404 for unknown", async () => {
    expect((await app.request("/api/connectors/nope")).status).toBe(404);
    expect((await app.request("/api/connectors/nope/test", { method: "POST" })).status).toBe(404);
    expect((await app.request("/api/connectors/nope/refresh", { method: "POST" })).status).toBe(404);
  });

  test("POST /:id/setup stores secret encrypted + setting, flips to ready, starts the event source, broadcasts", async () => {
    const seen: { connectorId: string; state: string }[] = [];
    const off = bus.on("connector_status", (p) => void seen.push({ connectorId: p.connectorId, state: p.state }));
    try {
      const res = await app.request("/api/connectors/fake/setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ values: { "fake.token": SECRET_VALUE, "fake.workspace": "acme" } }),
      });
      expect(res.status).toBe(200);
      const info = await json<any>(res);
      expect(info.state).toBe("ready");
      expect(info.requirements.find((r: any) => r.key === "fake.token").configured).toBe(true);
      expect(info.requirements.find((r: any) => r.key === "fake.workspace").configured).toBe(true);
      expect(JSON.stringify(info)).not.toContain(SECRET_VALUE);
      // secret is in the encrypted store, setting in settings
      expect(secrets.getSecret("fake.token")).toBe(SECRET_VALUE);
      expect(repo.getSetting<string | null>("fake.workspace", null)).toBe("acme");
      expect(repo.getSetting("fake.token", null)).toBeNull(); // never written as a setting
      expect(seen.some((s) => s.connectorId === "fake" && s.state === "ready")).toBe(true);
      // event source started now that it's ready
      expect(fake.started).toBeGreaterThanOrEqual(1);
      expect(info.eventSources[0].running).toBe(true);
    } finally {
      off();
    }
  });

  test("POST /:id/test runs selfTest", async () => {
    const res = await app.request("/api/connectors/fake/test", { method: "POST" });
    expect(res.status).toBe(200);
    const r = await json<any>(res);
    expect(r.ok).toBe(true);
    expect(r.detail).toBe("token accepted");
  });

  test("setup with '' clears the secret and the setting; connector goes back to needs_setup; source stopped", async () => {
    const stoppedBefore = fake.stopped;
    const res = await app.request("/api/connectors/fake/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ values: { "fake.token": "", "fake.workspace": "" } }),
    });
    expect(res.status).toBe(200);
    const info = await json<any>(res);
    expect(info.state).toBe("needs_setup");
    expect(info.requirements.find((r: any) => r.key === "fake.token").configured).toBe(false);
    expect(secrets.getSecret("fake.token")).toBe(""); // stored as '' (no delete in the secrets module)
    expect(repo.getSetting("fake.workspace", null)).toBeNull();
    expect(fake.stopped).toBeGreaterThan(stoppedBefore);
    expect(info.eventSources[0].running).toBe(false);
  });

  test("setup rejects unknown keys (400) and malformed bodies (400)", async () => {
    const bad = await app.request("/api/connectors/fake/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ values: { "other.key": "x" } }) });
    expect(bad.status).toBe(400);
    expect((await json<any>(bad)).issues[0]).toContain("other.key");
    const malformed = await app.request("/api/connectors/fake/setup", { method: "POST", headers: { "content-type": "application/json" }, body: "nope" });
    expect(malformed.status).toBe(400);
    // keys namespaced to the connector are accepted as settings
    const ns = await app.request("/api/connectors/fake/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ values: { "fake.extra": "1" } }) });
    expect(ns.status).toBe(200);
    expect(repo.getSetting<string | null>("fake.extra", null)).toBe("1");
    // ...unless the key looks like a credential: then it goes to the encrypted secrets store, never plaintext settings
    const tok = await app.request("/api/connectors/fake/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ values: { "fake.appToken": "xapp-1-abc" } }) });
    expect(tok.status).toBe(200);
    expect(repo.getSetting<string | null>("fake.appToken", null)).toBeNull();
    expect(secrets.getSecret("fake.appToken")).toBe("xapp-1-abc");
  });

  test("POST /:id/trust persists and raises tool policy; GET /categories counts", async () => {
    const res = await app.request("/api/connectors/fake/trust", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ trusted: false }) });
    expect(res.status).toBe(200);
    const info = await json<any>(res);
    expect(info.trusted).toBe(false);
    expect(info.tools.find((t: any) => t.name === "fake_read").policy).toBe("ask");
    expect(repo.getSetting<boolean | null>("connectors.trusted.fake", null)).toBe(false);
    expect(connectors.getConnectorRegistry().isTrusted("fake")).toBe(false);
    await app.request("/api/connectors/fake/trust", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ trusted: true }) });
    expect((await app.request("/api/connectors/fake/trust", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(400);

    const cats = await json<any[]>(await app.request("/api/connectors/categories"));
    const prod = cats.find((c) => c.id === "productivity");
    expect(prod.count).toBe(3); // fake + tasks + school
    expect(prod.ready).toBe(1); // tasks (fake cleared above; school needs setup until a source is connected)
    const web = cats.find((c) => c.id === "web");
    expect(web).toEqual({ id: "web", label: "Web", count: 1, ready: 0 });
    const total = cats.reduce((a, c) => a + c.count, 0);
    expect(total).toBe(connectors.getConnectorRegistry().size);
  });

  test("refresh re-registers tools and returns info", async () => {
    const res = await app.request("/api/connectors/fake2/refresh", { method: "POST" });
    expect(res.status).toBe(200);
    expect((await json<any>(res)).id).toBe("fake2");
    expect(connectors.getToolRegistry().has("fake2_read")).toBe(true);
  });
});

describe("mcp", () => {
  test("POST / creates a server (connect fails fast), env masked, state surfaced; GET / masks; PATCH keeps masked env; DELETE", async () => {
    const create = await app.request("/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "fakesrv", transport: "stdio", command: "definitely-not-a-binary-jarvis", args: ["--x"], env: { API_KEY: "shhh-secret-value" } }),
    });
    expect(create.status).toBe(201);
    const created = await json<any>(create);
    expect(created.name).toBe("fakesrv");
    expect(created.env.API_KEY).not.toContain("shhh");
    expect(created.env.API_KEY.startsWith("••••")).toBe(true);
    expect(created.connectorId).toBe("mcp_fakesrv");
    expect(["needs_setup", "error"]).toContain(created.state);
    expect(created.discovery.ok).toBe(false);
    expect(created.tools).toEqual([]);
    expect(connectors.getConnectorRegistry().has("mcp_fakesrv")).toBe(true);
    expect(JSON.stringify(created)).not.toContain("shhh-secret-value");

    // appears in the connector catalogue as a meta connector, untrusted
    const info = await json<any>(await app.request("/api/connectors/mcp_fakesrv"));
    expect(info.category).toBe("meta");
    expect(info.trusted).toBe(false);
    expect(info.host).toBe(true);

    const dupe = await app.request("/api/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "fakesrv", transport: "stdio", command: "x" }) });
    expect(dupe.status).toBe(409);
    const invalid = await app.request("/api/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "bad name!", transport: "http" }) });
    expect(invalid.status).toBe(400);

    const list = await json<any[]>(await app.request("/api/mcp"));
    expect(list).toHaveLength(1);
    expect(list[0].env.API_KEY.startsWith("••••")).toBe(true);
    expect(mk2.getMcpServer(created.id)!.env.API_KEY).toBe("shhh-secret-value"); // stored intact

    // PATCH with the masked value round-tripped keeps the real value; new key added
    const patch = await app.request(`/api/mcp/${created.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ env: { API_KEY: list[0].env.API_KEY, OTHER: "v" }, args: ["--y"] }) });
    expect(patch.status).toBe(200);
    expect(mk2.getMcpServer(created.id)!.env).toEqual({ API_KEY: "shhh-secret-value", OTHER: "v" });
    expect(mk2.getMcpServer(created.id)!.args).toEqual(["--y"]);

    // trust via /api/mcp and via /api/connectors both persist to the row
    const trust = await app.request(`/api/mcp/${created.id}/trust`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ trusted: true }) });
    expect(trust.status).toBe(200);
    expect(mk2.getMcpServer(created.id)!.trusted).toBe(true);
    expect(connectors.getConnectorRegistry().isTrusted("mcp_fakesrv")).toBe(true);
    await app.request("/api/connectors/mcp_fakesrv/trust", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ trusted: false }) });
    expect(mk2.getMcpServer(created.id)!.trusted).toBe(false);

    // test endpoint: one-shot probe fails cleanly
    const t = await json<any>(await app.request(`/api/mcp/${created.id}/test`, { method: "POST" }));
    expect(t.ok).toBe(false);
    expect(t.tools).toEqual([]);

    // disabling unloads the connector
    await app.request(`/api/mcp/${created.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
    expect(connectors.getConnectorRegistry().has("mcp_fakesrv")).toBe(false);

    const del = await app.request(`/api/mcp/${created.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect((await app.request(`/api/mcp/${created.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await app.request(`/api/mcp/${created.id}/test`, { method: "POST" })).status).toBe(404);
    expect(mk2.listMcpServers()).toHaveLength(0);
  });

  test("mcp_meta tools go through the same manager", async () => {
    const tools = connectors.getToolRegistry();
    const add = tools.get("add_mcp_server")!;
    const ctx = toolCtx();
    const r = await add.run(ctx, { name: "viaagent", transport: "http", url: "http://127.0.0.1:1/mcp" });
    expect(r.isError).toBeFalsy();
    expect(mk2.getMcpServerByName("viaagent")).not.toBeNull();
    const listed = await tools.get("list_mcp_servers")!.run(ctx, {});
    expect(listed.content[0]!.type === "text" && listed.content[0]!.text).toContain("viaagent");
    const rm = await tools.get("remove_mcp_server")!.run(ctx, { server: "viaagent" });
    expect(rm.isError).toBeFalsy();
    expect(mk2.getMcpServerByName("viaagent")).toBeNull();
    expect(connectors.getConnectorRegistry().has("mcp_viaagent")).toBe(false);
  });
});

describe("oauth", () => {
  test("GET /oauth/status lists oauth-capable connectors with connected flags", async () => {
    const res = await app.request("/oauth/status");
    expect(res.status).toBe(200);
    const rows = await json<any[]>(res);
    const g = rows.find((r) => r.id === "google");
    expect(g).toBeDefined();
    expect(g.connected).toBe(false);
    expect(g.startHint).toBe("/oauth/google/start");
    expect(rows.find((r) => r.id === "fake").connected).toBe(false);
  });

  test("spotify callback rejects missing code / error param with an HTML page", async () => {
    const noCode = await app.request("/oauth/spotify/callback");
    expect(noCode.status).toBe(400);
    expect(await noCode.text()).toContain("Missing authorization code");
    const denied = await app.request("/oauth/spotify/callback?error=access_denied");
    expect(await denied.text()).toContain("access_denied");
    // with a code but no pending PKCE verifier the exchange fails before any network call
    const stale = await app.request("/oauth/spotify/callback?code=abc&state=zzz");
    expect(stale.status).toBe(400);
    expect(await stale.text()).toContain("Spotify connection failed");
  });
});

describe("connectors_meta tools", () => {
  test("list_connectors + connector_setup_instructions read live registry state", async () => {
    const tools = connectors.getToolRegistry();
    const ctx = toolCtx();
    const list = await tools.get("list_connectors")!.run(ctx, { state: "needs_setup" });
    const text = list.content[0]!.type === "text" ? list.content[0]!.text : "";
    expect(text).toContain("fake");
    expect(text).toContain("google");
    const instr = await tools.get("connector_setup_instructions")!.run(ctx, { id: "google" });
    const itext = instr.content[0]!.type === "text" ? instr.content[0]!.text : "";
    expect(itext).toContain("google_client_id");
    expect(itext).toContain("MISSING");
    const missing = await tools.get("connector_setup_instructions")!.run(ctx, { id: "nope" });
    expect(missing.isError).toBe(true);
  });
});
