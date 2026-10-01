// `/api/pulse` — feed, heartbeat trigger, settings, manual events, snooze (MK2-API.md).
import { Hono } from "hono";
import { z } from "zod";
import * as repo from "../../db/repo";
import * as mk2 from "../../db/repo-mk2";
import {
  engineStats,
  getPulseSourcesAsync,
  getQuietStatus,
  injectEvent,
  isRunning,
  nextHeartbeatAt,
  pulseSettings,
  runHeartbeat,
  snooze,
} from "../../pulse";
import { hostLog } from "../../core/host";
import { readSettings } from "./settings";

const r = new Hono();

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const modelString = z.string().min(1).max(100).regex(/^[a-z0-9][a-z0-9._:-]*$/i, "model id");

const PulseSettingsUpdate = z
  .object({
    intervalMin: z.number().int().min(1).max(1440).optional(),
    debounceSec: z.number().int().min(0).max(600).optional(),
    quietStart: z.string().regex(HHMM, "HH:MM").optional(),
    quietEnd: z.string().regex(HHMM, "HH:MM").optional(),
    channels: z.array(z.string().min(1).max(40)).max(20).optional(),
    model: modelString.nullable().optional(),
    /** Epoch ms; null clears the snooze. */
    quietUntil: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();

const EventInput = z
  .object({
    type: z.string().min(1).max(120).regex(/^[a-z0-9_.-]+$/i, "dot.namespaced type"),
    title: z.string().min(1).max(300),
    data: z.record(z.unknown()).optional(),
    urgency: z.enum(["low", "normal", "high"]).optional(),
    source: z.string().min(1).max(60).optional(),
    fingerprint: z.string().min(1).max(300).optional(),
  })
  .strict();

const QuietInput = z.object({ minutes: z.number().int().min(0).max(7 * 24 * 60) });

function intParam(v: string | undefined, def: number, max: number): number {
  const n = Number.parseInt(v ?? "", 10);
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.min(n, max);
}

async function readJson(c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown> | null> {
  const raw = await c.req.json().catch(() => null);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function issues(err: z.ZodError) {
  return err.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

function settingsView() {
  const s = readSettings().pulse;
  const p = pulseSettings();
  const q = getQuietStatus();
  return {
    ...s,
    quietUntil: p.quietUntil,
    quiet: q.quiet,
    quietReason: q.reason,
    quietEndsAt: q.until,
    effectiveModel: p.model || p.agentModel,
    briefingHour: p.briefingHour,
    timezone: p.timezone,
  };
}

// GET /feed?limit=50 → {pulses, events, pendingEvents, sources, quiet, quietUntil, nextHeartbeatAt, engine}
r.get("/feed", async (c) => {
  const limit = intParam(c.req.query("limit"), 50, 200);
  const q = getQuietStatus();
  const [sources] = await Promise.all([getPulseSourcesAsync()]);
  return c.json({
    pulses: mk2.listPulses(limit),
    events: mk2.listEvents({ limit }),
    pendingEvents: mk2.listUnhandledEvents(limit),
    sources,
    quiet: q.quiet,
    quietUntil: q.until,
    nextHeartbeatAt: nextHeartbeatAt(),
    engine: engineStats(),
  });
});

r.get("/sources", async (c) => c.json({ sources: await getPulseSourcesAsync() }));

// POST /trigger → 202 {ok} (runs a heartbeat now; the pulse arrives on WS global `pulse`)
r.post("/trigger", (c) => {
  if (!isRunning()) return c.json({ error: "pulse engine is not running" }, 503);
  runHeartbeat("manual").catch((e) => hostLog("pulse", "error", "manual heartbeat failed", { error: e }));
  return c.json({ ok: true }, 202);
});

// POST /trigger/sync → {ok, pulseId?} (waits for the turn; dev/testing)
r.post("/trigger/sync", async (c) => {
  if (!isRunning()) return c.json({ error: "pulse engine is not running" }, 503);
  try {
    const res = await runHeartbeat("manual");
    return c.json({ ok: true, pulseId: res?.pulseId });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 500);
  }
});

r.get("/settings", (c) => c.json(settingsView()));

r.put("/settings", async (c) => {
  const raw = await readJson(c);
  if (!raw) return c.json({ error: "body must be a JSON object" }, 400);
  const parsed = PulseSettingsUpdate.safeParse(raw);
  if (!parsed.success) return c.json({ error: "invalid pulse settings", issues: issues(parsed.error) }, 400);
  const u = parsed.data;
  if (u.intervalMin !== undefined) repo.setSetting("pulse.intervalMin", u.intervalMin);
  if (u.debounceSec !== undefined) repo.setSetting("pulse.debounceSec", u.debounceSec);
  if (u.quietStart !== undefined) repo.setSetting("pulse.quietStart", u.quietStart);
  if (u.quietEnd !== undefined) repo.setSetting("pulse.quietEnd", u.quietEnd);
  if (u.channels !== undefined) repo.setSetting("pulse.channels", Array.from(new Set(u.channels)));
  if (u.model !== undefined) repo.setSetting("pulse.model", u.model);
  if (u.quietUntil !== undefined) repo.setSetting("pulse.quietUntil", u.quietUntil);
  return c.json(settingsView());
});

// POST /events {type,title,data?,urgency?,source?,fingerprint?} → 201 JarvisEvent
r.post("/events", async (c) => {
  const raw = await readJson(c);
  if (!raw) return c.json({ error: "body must be a JSON object" }, 400);
  const parsed = EventInput.safeParse(raw);
  if (!parsed.success) return c.json({ error: "invalid event", issues: issues(parsed.error) }, 400);
  const ev = injectEvent({ ...parsed.data, source: parsed.data.source ?? "manual" });
  if (!ev) return c.json({ error: "event deduped: an identical fingerprint was seen within the last 24h" }, 409);
  return c.json(ev, 201);
});

r.get("/events", (c) => {
  const limit = intParam(c.req.query("limit"), 100, 500);
  const unhandledOnly = /^(1|true|yes)$/i.test(c.req.query("unhandled") ?? "");
  const type = c.req.query("type") || undefined;
  return c.json({ events: mk2.listEvents({ limit, unhandledOnly, type }) });
});

// POST /quiet {minutes} → {quietUntil} (0 clears)
r.post("/quiet", async (c) => {
  const raw = await readJson(c);
  if (!raw) return c.json({ error: "body must be a JSON object" }, 400);
  const parsed = QuietInput.safeParse(raw);
  if (!parsed.success) return c.json({ error: "invalid body", issues: issues(parsed.error) }, 400);
  const quietUntil = snooze(parsed.data.minutes);
  return c.json({ quietUntil, quiet: getQuietStatus().quiet });
});

r.delete("/quiet", (c) => {
  snooze(0);
  return c.json({ quietUntil: null, quiet: getQuietStatus().quiet });
});

r.get("/:id", (c) => {
  const p = mk2.getPulse(c.req.param("id"));
  if (!p) return c.json({ error: "pulse not found" }, 404);
  return c.json(p);
});

export default r;
