import { Hono } from "hono";
import { PushSubscriptionPayload } from "@jarvis/shared";
import * as repo from "../../db/repo";
import { getVapidPublicKey, sendPushToAll } from "../../push";

const r = new Hono();

r.get("/vapid", (c) => c.json({ publicKey: getVapidPublicKey() }));

r.post("/subscribe", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = PushSubscriptionPayload.safeParse(body);
  if (!parsed.success) return c.json({ error: "invalid subscription" }, 400);
  const { endpoint, keys, deviceLabel } = parsed.data;
  repo.addPushSubscription({
    endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    deviceLabel: deviceLabel ?? null,
  });
  return c.json({ ok: true });
});

r.post("/test", async (c) => {
  await sendPushToAll({ title: "JARVIS", body: "Test notification ✅", url: "/" });
  return c.json({ ok: true });
});

export default r;
