// `/api/presence` — wake word + ambient listening on the Mac (roadmap "make
// JARVIS feel alive"): status (helper compiled, permissions, instructions),
// settings (presence.enabled / wakeWord / chime / bargeInCancels) and a 3 s mic
// test that first speaks "Listening, sir.".
import { Hono, type Context } from "hono";
import { PresenceSettingsUpdate } from "@jarvis/shared";
import { applyPresenceSettings, getPresenceStatus, runPresenceTest } from "../../presence";
import { hostLog } from "../../core/host";

const r = new Hono();
const SCOPE = "presence.api";

async function jsonBody(c: Context): Promise<unknown> {
  try {
    const text = await c.req.text();
    if (!text.trim()) return {};
    return JSON.parse(text);
  } catch {
    return null;
  }
}

r.get("/status", (c) => c.json(getPresenceStatus()));

r.get("/settings", (c) => c.json(getPresenceStatus().settings));

r.put("/settings", async (c) => {
  const body = await jsonBody(c);
  if (body === null || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "body must be a JSON object" }, 400);
  const parsed = PresenceSettingsUpdate.safeParse(body);
  if (!parsed.success) return c.json({ error: "invalid body", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
  try {
    const settings = await applyPresenceSettings(parsed.data);
    return c.json({ ...getPresenceStatus(), settings });
  } catch (e) {
    const message = (e as Error)?.message ?? String(e);
    hostLog(SCOPE, "error", "settings update failed", { error: message });
    return c.json({ error: message }, 500);
  }
});

r.post("/test", async (c) => {
  try {
    return c.json(await runPresenceTest());
  } catch (e) {
    const message = (e as Error)?.message ?? String(e);
    hostLog(SCOPE, "error", "presence test failed", { error: message });
    return c.json({ ok: false, error: message }, 500);
  }
});

export default r;
