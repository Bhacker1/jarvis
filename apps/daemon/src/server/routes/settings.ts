import { Hono } from "hono";
import { DEFAULT_CONCURRENCY } from "../../config";
import * as repo from "../../db/repo";

const r = new Hono();

r.get("/", (c) =>
  c.json({
    concurrency: Number(repo.getSetting("concurrency", DEFAULT_CONCURRENCY)),
    defaultModel: repo.getSetting<string | null>("defaultModel", null),
    defaultPermissionMode: repo.getSetting<string>("defaultPermissionMode", "bypassPermissions"),
  }),
);

r.put("/", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (typeof body.concurrency === "number" && body.concurrency >= 1 && body.concurrency <= 8) {
    repo.setSetting("concurrency", body.concurrency);
  }
  if (typeof body.defaultModel === "string" || body.defaultModel === null) {
    repo.setSetting("defaultModel", body.defaultModel);
  }
  if (typeof body.defaultPermissionMode === "string") {
    repo.setSetting("defaultPermissionMode", body.defaultPermissionMode);
  }
  return c.json({
    concurrency: Number(repo.getSetting("concurrency", DEFAULT_CONCURRENCY)),
    defaultModel: repo.getSetting<string | null>("defaultModel", null),
    defaultPermissionMode: repo.getSetting<string>("defaultPermissionMode", "bypassPermissions"),
  });
});

export default r;
