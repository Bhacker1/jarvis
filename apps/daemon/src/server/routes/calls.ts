// `/api/calls` — place / list / answer / say / decline / hang up (MK2-API "Calls").
// Bodies are zod-validated (400); unknown ids 404; wrong-state transitions 409;
// a call that was not placed (quiet hours, disabled, busy) answers 409 with
// {ok:false, reason}. Twilio webhooks live elsewhere (/hooks/twilio/*, not here).
import { Hono, type Context } from "hono";
import type { z } from "zod";
import { CallHangupRequest, CallSayRequest, PlaceCallRequest } from "@jarvis/shared";
import * as calls from "../../calls";
import { hostLog } from "../../core/host";

const r = new Hono();
const SCOPE = "calls.api";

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

function fail(c: Context, e: unknown, what: string) {
  if (e instanceof calls.CallError) return c.json({ error: e.message }, e.status);
  const message = e instanceof Error ? e.message : String(e);
  hostLog(SCOPE, "error", `${what} failed`, { error: message });
  return c.json({ error: message }, 500);
}

function placed(c: Context, res: calls.PlaceCallResult) {
  if (!res.ok) return c.json({ ok: false, reason: res.reason, callId: res.call?.id ?? null, status: res.call?.status ?? null }, 409);
  return c.json({ ok: true, callId: res.call.id, backend: res.call.backend, status: res.call.status, note: res.note ?? null, call: res.call });
}

r.post("/", async (c) => {
  const body = await jsonBody(c);
  if (body === null) return c.json({ error: "body must be JSON" }, 400);
  const parsed = PlaceCallRequest.safeParse(body);
  if (!parsed.success) return invalid(c, parsed.error);
  try {
    const { message, urgency, interactive, backend } = parsed.data;
    return placed(c, await calls.placeCall({ message, urgency, interactive, backend, source: "ui" }));
  } catch (e) {
    return fail(c, e, "place call");
  }
});

r.post("/test", async (c) => {
  try {
    return placed(c, await calls.placeTestCall());
  } catch (e) {
    return fail(c, e, "test call");
  }
});

r.get("/", (c) => {
  const raw = Number(c.req.query("limit") ?? 50);
  const limit = Number.isFinite(raw) ? Math.max(1, Math.min(500, Math.floor(raw))) : 50;
  try {
    return c.json(calls.listCalls(limit));
  } catch (e) {
    return fail(c, e, "list calls");
  }
});

r.get("/:id", (c) => {
  try {
    return c.json(calls.getCall(c.req.param("id")));
  } catch (e) {
    return fail(c, e, "get call");
  }
});

r.post("/:id/answer", (c) => {
  try {
    const { call, opening } = calls.answerCall(c.req.param("id"));
    return c.json({ ok: true, opening, call });
  } catch (e) {
    return fail(c, e, "answer call");
  }
});

r.post("/:id/say", async (c) => {
  const body = await jsonBody(c);
  if (body === null) return c.json({ error: "body must be JSON" }, 400);
  const parsed = CallSayRequest.safeParse(body);
  if (!parsed.success) return invalid(c, parsed.error);
  try {
    const { reply, hangup, call } = await calls.sayToCall(c.req.param("id"), parsed.data.text);
    return c.json({ ok: true, reply, hangup, call });
  } catch (e) {
    return fail(c, e, "say to call");
  }
});

r.post("/:id/decline", (c) => {
  try {
    return c.json({ ok: true, call: calls.declineCall(c.req.param("id")) });
  } catch (e) {
    return fail(c, e, "decline call");
  }
});

r.post("/:id/hangup", async (c) => {
  const body = await jsonBody(c);
  if (body === null) return c.json({ error: "body must be JSON" }, 400);
  const parsed = CallHangupRequest.safeParse(body);
  if (!parsed.success) return invalid(c, parsed.error);
  try {
    return c.json({ ok: true, call: calls.hangupCall(c.req.param("id"), parsed.data.reason) });
  } catch (e) {
    return fail(c, e, "hang up call");
  }
});

export default r;
