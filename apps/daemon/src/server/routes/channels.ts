// `/api/channels` — channel status, setup, pairing codes, test sends (MK2-API).
// All bodies are zod-validated; unknown channels are 404; pairing errors map to
// 404 (no match) / 410 (expired) / 400 (bad code). Requirement values are never
// returned — only `configured` flags.
import { Hono, type Context } from "hono";
import { z } from "zod";
import { AddAllowlistRequest, ChannelTestRequest, ConfirmPairingRequest, ConnectorSetupRequest } from "@jarvis/shared";
import * as channels from "../../channels";
import { hostLog } from "../../core/host";

const r = new Hono();
const SCOPE = "channels.api";

async function jsonBody(c: Context): Promise<unknown> {
  try {
    const text = await c.req.text();
    if (!text.trim()) return {};
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function invalid(c: Context, err: z.ZodError) {
  return c.json({ error: "invalid body", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
}

type Status = 400 | 404 | 409 | 410 | 500;

function fail(c: Context, e: unknown, what: string) {
  if (e instanceof channels.ChannelError) return c.json({ error: e.message }, e.status as Status);
  const message = e instanceof Error ? e.message : String(e);
  hostLog(SCOPE, "error", `${what} failed`, { error: message });
  return c.json({ error: message }, 500);
}

/** Loose code body: accept "123456", "123 456", 123456 — normalised before the strict check. */
const ConfirmBody = z.preprocess(
  (v) => (v && typeof v === "object" && "code" in v ? { ...(v as Record<string, unknown>), code: String((v as { code: unknown }).code ?? "").replace(/\D/g, "") } : v),
  ConfirmPairingRequest,
);

const BroadcastBody = z.object({
  text: z.string().min(1).max(20_000),
  urgency: z.enum(["low", "normal", "high"]).optional(),
  channels: z.array(z.string().min(1)).max(20).optional(),
});

r.get("/", async (c) => {
  try {
    return c.json(await channels.listChannelInfo());
  } catch (e) {
    return fail(c, e, "list channels");
  }
});

r.get("/:id", async (c) => {
  try {
    return c.json(await channels.getChannelInfo(c.req.param("id")));
  } catch (e) {
    return fail(c, e, "get channel");
  }
});

r.post("/:id/setup", async (c) => {
  const parsed = ConnectorSetupRequest.safeParse(await jsonBody(c));
  if (!parsed.success) return invalid(c, parsed.error);
  try {
    return c.json(await channels.setupChannel(c.req.param("id"), parsed.data.values));
  } catch (e) {
    return fail(c, e, "setup channel");
  }
});

r.post("/:id/pairings/confirm", async (c) => {
  const parsed = ConfirmBody.safeParse(await jsonBody(c));
  if (!parsed.success) return invalid(c, parsed.error);
  try {
    const res = channels.confirmPairing(c.req.param("id"), parsed.data.code, parsed.data.label);
    return c.json(res);
  } catch (e) {
    return fail(c, e, "confirm pairing");
  }
});

r.delete("/:id/pairings/:target", (c) => {
  try {
    return c.json(channels.revokePairing(c.req.param("id"), decodeURIComponent(c.req.param("target"))));
  } catch (e) {
    return fail(c, e, "revoke pairing");
  }
});

/** Allowlist a target directly (the owner's own address/number) — needed for e-mail, handy elsewhere. */
r.post("/:id/allowlist", async (c) => {
  const parsed = AddAllowlistRequest.safeParse(await jsonBody(c));
  if (!parsed.success) return invalid(c, parsed.error);
  try {
    const res = channels.addAllowlistEntry(c.req.param("id"), parsed.data.target, parsed.data.name);
    return c.json(res, res.added ? 201 : 200);
  } catch (e) {
    return fail(c, e, "add allowlist entry");
  }
});

r.post("/:id/test", async (c) => {
  const parsed = ChannelTestRequest.safeParse(await jsonBody(c));
  if (!parsed.success) return invalid(c, parsed.error);
  try {
    return c.json(await channels.testChannel(c.req.param("id"), parsed.data.text, parsed.data.target));
  } catch (e) {
    return fail(c, e, "test channel");
  }
});

/** Fan a message out to several channels (UI "notify me everywhere" / dev tooling). */
r.post("/broadcast", async (c) => {
  const parsed = BroadcastBody.safeParse(await jsonBody(c));
  if (!parsed.success) return invalid(c, parsed.error);
  try {
    const res = await channels.broadcast({ text: parsed.data.text, urgency: parsed.data.urgency }, { channels: parsed.data.channels });
    return c.json(res, res.delivered.length || !res.failed.length ? 200 : 502);
  } catch (e) {
    return fail(c, e, "broadcast");
  }
});

export default r;
