// `/api/mcp` — MCP server CRUD + test + trust (MK2-API). Env values are always
// masked on the way out; masked values sent back on PATCH keep the stored value.
import { Hono, type Context } from "hono";
import { z } from "zod";
import { CreateMcpServerRequest, UpdateMcpServerRequest } from "@jarvis/shared";
import { validateServerConfig } from "@jarvis/connectors";
import * as mk2 from "../../db/repo-mk2";
import * as connectors from "../../connectors";
import { toServerConfig } from "../../connectors/mcp";

const r = new Hono();

const TrustBody = z.object({ trusted: z.boolean() });

async function jsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

function issues(err: { issues: { path: (string | number)[]; message: string }[] }) {
  return err.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

function fail(c: Context, e: unknown) {
  const err = e as Error & { status?: number };
  if (err?.status === 503) return c.json({ error: err.message }, 503);
  return c.json({ error: err?.message ?? String(e) }, 500);
}

r.get("/", async (c) => {
  try {
    return c.json(await connectors.listMcpServerInfos());
  } catch (e) {
    return fail(c, e);
  }
});

r.post("/", async (c) => {
  const parsed = CreateMcpServerRequest.safeParse(await jsonBody(c));
  if (!parsed.success) return c.json({ error: "invalid MCP server", issues: issues(parsed.error) }, 400);
  const body = parsed.data;
  if (mk2.getMcpServerByName(body.name)) return c.json({ error: `MCP server "${body.name}" already exists` }, 409);
  const problems = validateServerConfig(
    toServerConfig({ id: "new", name: body.name, transport: body.transport, command: body.command ?? null, args: body.args, url: body.url ?? null, env: body.env, trusted: body.trusted, enabled: body.enabled, createdAt: 0 }),
  );
  if (problems.length) return c.json({ error: "invalid MCP server config", issues: problems.map((p) => ({ path: "", message: p })) }, 400);
  try {
    const { server, discovery } = await connectors.addMcpServer(body);
    return c.json({ ...server, tools: discovery.tools, discovery }, 201);
  } catch (e) {
    return fail(c, e);
  }
});

r.get("/:id", async (c) => {
  try {
    const info = await connectors.getMcpServerInfo(c.req.param("id"));
    if (!info) return c.json({ error: "MCP server not found" }, 404);
    return c.json(info);
  } catch (e) {
    return fail(c, e);
  }
});

r.patch("/:id", async (c) => {
  const parsed = UpdateMcpServerRequest.safeParse(await jsonBody(c));
  if (!parsed.success) return c.json({ error: "invalid update", issues: issues(parsed.error) }, 400);
  const existing = mk2.getMcpServer(c.req.param("id"));
  if (!existing) return c.json({ error: "MCP server not found" }, 404);
  const next = { ...existing, ...parsed.data, command: parsed.data.command === undefined ? existing.command : parsed.data.command, url: parsed.data.url === undefined ? existing.url : parsed.data.url };
  const problems = validateServerConfig(toServerConfig({ ...next, env: existing.env, args: parsed.data.args ?? existing.args }));
  if (problems.length) return c.json({ error: "invalid MCP server config", issues: problems.map((p) => ({ path: "", message: p })) }, 400);
  try {
    const info = await connectors.updateMcpServer(existing.id, parsed.data);
    if (!info) return c.json({ error: "MCP server not found" }, 404);
    return c.json(info);
  } catch (e) {
    return fail(c, e);
  }
});

r.delete("/:id", async (c) => {
  try {
    const ok = await connectors.removeMcpServer(c.req.param("id"));
    if (!ok) return c.json({ error: "MCP server not found" }, 404);
    return c.json({ ok: true });
  } catch (e) {
    return fail(c, e);
  }
});

r.post("/:id/test", async (c) => {
  try {
    const result = await connectors.testMcpServer(c.req.param("id"));
    if (!result) return c.json({ error: "MCP server not found" }, 404);
    return c.json(result);
  } catch (e) {
    return fail(c, e);
  }
});

r.post("/:id/trust", async (c) => {
  const parsed = TrustBody.safeParse(await jsonBody(c));
  if (!parsed.success) return c.json({ error: "invalid body: expected {trusted: boolean}", issues: issues(parsed.error) }, 400);
  try {
    const info = await connectors.setMcpServerTrusted(c.req.param("id"), parsed.data.trusted);
    if (!info) return c.json({ error: "MCP server not found" }, 404);
    return c.json(info);
  } catch (e) {
    return fail(c, e);
  }
});

export default r;
