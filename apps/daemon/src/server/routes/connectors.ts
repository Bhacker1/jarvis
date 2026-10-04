// `/api/connectors` — catalogue, status, setup (stores secrets/settings), test,
// trust, refresh, categories (MK2-API). Mounted by server/app.ts.
import { Hono, type Context } from "hono";
import { ConnectorSetupRequest, SetConnectorTrustRequest } from "@jarvis/shared";
import * as connectors from "../../connectors";

const r = new Hono();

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

/** Map module errors to HTTP. */
function fail(c: Context, e: unknown) {
  const err = e as Error & { status?: number; issues?: string[] };
  if (err?.status === 404) return c.json({ error: err.message }, 404);
  if (err?.status === 400) return c.json({ error: err.message, issues: err.issues ?? [] }, 400);
  if (err?.status === 503) return c.json({ error: err.message }, 503);
  return c.json({ error: err?.message ?? String(e) }, 500);
}

r.get("/", async (c) => {
  try {
    const list = await connectors.listConnectorInfo();
    const category = c.req.query("category");
    const state = c.req.query("state");
    const filtered = list.filter((x) => (!category || x.category === category) && (!state || x.state === state));
    return c.json({ connectors: filtered });
  } catch (e) {
    return fail(c, e);
  }
});

r.get("/categories", async (c) => {
  try {
    return c.json(await connectors.listCategories());
  } catch (e) {
    return fail(c, e);
  }
});

r.get("/:id", async (c) => {
  try {
    const info = await connectors.getConnectorInfo(c.req.param("id"));
    if (!info) return c.json({ error: `connector "${c.req.param("id")}" not found` }, 404);
    return c.json(info);
  } catch (e) {
    return fail(c, e);
  }
});

r.post("/:id/setup", async (c) => {
  const parsed = ConnectorSetupRequest.safeParse(await jsonBody(c));
  if (!parsed.success) return c.json({ error: "invalid body: expected {values: Record<key, string>}", issues: issues(parsed.error) }, 400);
  try {
    return c.json(await connectors.setupConnector(c.req.param("id"), parsed.data.values));
  } catch (e) {
    return fail(c, e);
  }
});

r.post("/:id/test", async (c) => {
  try {
    return c.json(await connectors.testConnector(c.req.param("id")));
  } catch (e) {
    return fail(c, e);
  }
});

r.post("/:id/trust", async (c) => {
  const parsed = SetConnectorTrustRequest.safeParse(await jsonBody(c));
  if (!parsed.success) return c.json({ error: "invalid body: expected {trusted: boolean}", issues: issues(parsed.error) }, 400);
  try {
    return c.json(await connectors.setConnectorTrusted(c.req.param("id"), parsed.data.trusted));
  } catch (e) {
    return fail(c, e);
  }
});

r.post("/:id/refresh", async (c) => {
  try {
    return c.json(await connectors.refreshConnector(c.req.param("id")));
  } catch (e) {
    return fail(c, e);
  }
});

// POST /reload → {registered, removed, tools}: re-import owner-built connectors (packages/connectors/src/custom).
r.post("/reload", async (c) => {
  try {
    return c.json(await connectors.reloadCustomConnectors());
  } catch (e) {
    return fail(c, e);
  }
});

export default r;
