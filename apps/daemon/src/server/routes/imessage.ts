// `/api/imessage` — contacts, threads, log, settings, kill switch, pending
// cancellation / send-now, owner-initiated sends and Mac status (docs/IMESSAGE.md).
// Owner / UI auth only: protocol-run tokens get 403 on EVERY route here,
// GETs included, because the responses contain message content.
import { Hono, type Context } from "hono";
import { z } from "zod";
import { handleKey, readThread, tryNormalizeHandle } from "@jarvis/connectors";
import * as repo from "../../db/repo";
import { requireInternal } from "../../core/internal-token";
import {
  countLog,
  deleteContact,
  getContact,
  getIMessageService,
  getIMessageSettings,
  getLog,
  IMESSAGE_LOG_STATUSES,
  IMESSAGE_SETTING_DEFAULTS,
  listContacts,
  listLog,
  listThreadSummaries,
  resolveOwnerHandleSources,
  upsertContact,
  type IMessageLogStatus,
} from "../../imessage";
import { probeMac, type MacProbeResult } from "../../imessage/status";
import { startOfLocalDay } from "../../pulse/quiet";

const r = new Hono();

/** Injectable Mac probe (tests). */
let macProbe: () => Promise<MacProbeResult> = probeMac;
export function __setMacProbeForTests(fn: (() => Promise<MacProbeResult>) | null): void {
  macProbe = fn ?? probeMac;
}

r.use("*", async (c, next) => {
  if (requireInternal(c)?.kind === "protocol") return c.json({ error: "protocol run tokens may not use /api/imessage" }, 403);
  await next();
});

async function body(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}
const bad = (c: Context, err: z.ZodError) => c.json({ error: "invalid body", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);

// ---- contacts ---------------------------------------------------------------

r.get("/contacts", (c) => c.json({ contacts: listContacts() }));

const ContactBody = z
  .object({
    displayName: z.string().max(120).nullable().optional(),
    contactRef: z.string().max(200).nullable().optional(),
    policy: z.enum(["auto", "draft", "ignore"]).optional(),
    voice: z.enum(["owner", "jarvis"]).optional(),
    allowGroup: z.boolean().optional(),
    notes: z.string().max(4000).nullable().optional(),
    styleOverrides: z.string().max(2000).nullable().optional(),
  })
  .strict();

r.put("/contacts/:handle", async (c) => {
  const raw = decodeURIComponent(c.req.param("handle"));
  const handle = tryNormalizeHandle(raw) ?? (handleKey(raw) && /^\d{3,6}$/.test(handleKey(raw)) ? handleKey(raw) : null);
  if (!handle) return c.json({ error: `"${raw}" is not a phone number, email or short code` }, 400);
  const parsed = ContactBody.safeParse(await body(c));
  if (!parsed.success) return bad(c, parsed.error);
  return c.json(upsertContact({ handle, ...parsed.data }));
});

r.delete("/contacts/:handle", (c) => {
  const raw = decodeURIComponent(c.req.param("handle"));
  const ok = deleteContact(raw);
  return ok ? c.json({ ok: true, handle: handleKey(raw) }) : c.json({ error: "contact not found" }, 404);
});

// ---- threads / log ----------------------------------------------------------

r.get("/threads", (c) => {
  const limit = Math.min(200, Math.max(1, Number(c.req.query("limit") ?? 50) || 50));
  const threads = listThreadSummaries(limit).map((t) => {
    const k = getContact(t.handleNorm);
    return { ...t, contact: k ? { displayName: k.displayName, policy: k.policy, voice: k.voice, allowGroup: k.allowGroup } : null };
  });
  return c.json({ threads });
});

r.get("/threads/:id", async (c) => {
  const id = decodeURIComponent(c.req.param("id"));
  const isGuid = /;[+-];/.test(id);
  const key = isGuid ? id : handleKey(id);
  if (!key) return c.json({ error: "invalid thread id" }, 400);
  const limit = Math.min(200, Math.max(1, Number(c.req.query("limit") ?? getIMessageSettings().contextMessages) || 20));
  let messages: Awaited<ReturnType<typeof readThread>> = [];
  let messagesError: string | undefined;
  try {
    messages = await readThread(key, limit);
  } catch (e) {
    messagesError = e instanceof Error ? e.message : String(e);
  }
  const log = listLog({ ...(isGuid ? { chatGuid: key } : { handle: key }), limit: 200 });
  const contact = isGuid ? null : getContact(key);
  return c.json({ id: key, isGroup: isGuid && /;\+;/.test(key), contact, messages, log, ...(messagesError ? { messagesError } : {}) });
});

r.get("/log", (c) => {
  const status = c.req.query("status");
  const statuses = status
    ? (status.split(",").map((s) => s.trim()).filter(Boolean) as IMessageLogStatus[])
    : undefined;
  if (statuses?.some((s) => !IMESSAGE_LOG_STATUSES.includes(s))) return c.json({ error: `status must be one of ${IMESSAGE_LOG_STATUSES.join(", ")}` }, 400);
  const handle = c.req.query("handle");
  const limit = Math.min(1000, Math.max(1, Number(c.req.query("limit") ?? 100) || 100));
  return c.json({ entries: listLog({ statuses, ...(handle ? { handle } : {}), limit }) });
});

// ---- settings / kill switch -------------------------------------------------

const HHMM = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/);
const SettingsBody = z
  .object({
    enabled: z.boolean(),
    defaultPolicy: z.enum(["auto", "draft", "ignore"]),
    allowGroups: z.boolean(),
    allowUnknown: z.boolean(),
    allowShortCodes: z.boolean(),
    quietHours: z.object({ start: HHMM, end: HHMM }).nullable(),
    rate: z.object({ perContactPerHour: z.number().int().min(0).max(1000).optional(), globalPerHour: z.number().int().min(0).max(10000).optional() }).strict(),
    modelCalls: z.object({ perContactPerHour: z.number().int().min(0).max(1000).optional(), globalPerHour: z.number().int().min(0).max(10000).optional() }).strict(),
    minGapSec: z.number().int().min(0).max(86400),
    contextMessages: z.number().int().min(0).max(200),
    styleProfile: z.string().max(4000),
    readBack: z.enum(["always", "ambiguous", "never"]),
    autoSendDelaySec: z.number().int().min(0).max(3600),
    defaultVoice: z.enum(["owner", "jarvis"]),
    ownerHandles: z.array(z.string().max(200)).max(20),
  })
  .partial()
  .strict();

/** settings.ownerHandles = the editable imessage.ownerHandles list only; settings.pairedOwner = channels.imessage.owner (read-only here). */
function settingsResponse() {
  const owners = resolveOwnerHandleSources(<T,>(k: string, f: T) => repo.getSetting<T>(k, f));
  return { settings: { ...getIMessageSettings(), ownerHandles: owners.ownerHandles, pairedOwner: owners.pairedOwner }, defaults: IMESSAGE_SETTING_DEFAULTS };
}

r.get("/settings", (c) => c.json(settingsResponse()));

r.put("/settings", async (c) => {
  const parsed = SettingsBody.safeParse(await body(c));
  if (!parsed.success) return bad(c, parsed.error);
  const v = parsed.data;
  if (v.ownerHandles) {
    const badHandle = v.ownerHandles.find((h) => !tryNormalizeHandle(h));
    if (badHandle) return c.json({ error: `"${badHandle}" is not a phone number or email` }, 400);
  }
  const set = (k: string, val: unknown) => repo.setSetting(k, val);
  const { pairedOwner } = resolveOwnerHandleSources(<T,>(k: string, f: T) => repo.getSetting<T>(k, f));
  // The paired owner is stored in channels.imessage.owner; never copy it into the editable list.
  const editableOwners = (hs: string[]) => [...new Set(hs.map((h) => tryNormalizeHandle(h)!))].filter((h) => handleKey(h) !== pairedOwner);
  for (const [k, val] of Object.entries(v)) {
    if (k === "rate") {
      const rate = val as { perContactPerHour?: number; globalPerHour?: number };
      if (rate.perContactPerHour !== undefined) set("imessage.rate.perContactPerHour", rate.perContactPerHour);
      if (rate.globalPerHour !== undefined) set("imessage.rate.globalPerHour", rate.globalPerHour);
    } else if (k === "modelCalls") {
      const mc = val as { perContactPerHour?: number; globalPerHour?: number };
      if (mc.perContactPerHour !== undefined) set("imessage.modelCalls.perContactPerHour", mc.perContactPerHour);
      if (mc.globalPerHour !== undefined) set("imessage.modelCalls.globalPerHour", mc.globalPerHour);
    } else if (k === "enabled") continue; // through the kill switch below (cancels timers)
    else set(`imessage.${k}`, k === "ownerHandles" ? editableOwners(val as string[]) : val);
  }
  if (v.enabled !== undefined) getIMessageService().setEnabled(v.enabled);
  return c.json(settingsResponse());
});

const KillBody = z.object({ enabled: z.boolean() }).strict();
r.post("/kill", async (c) => {
  const parsed = KillBody.safeParse(await body(c));
  if (!parsed.success) return bad(c, parsed.error);
  return c.json(getIMessageService().setEnabled(parsed.data.enabled));
});

// ---- pending / send -----------------------------------------------------------

r.post("/pending/:logId/cancel", (c) => {
  const id = c.req.param("logId");
  const e = getLog(id);
  if (!e) return c.json({ error: "log entry not found" }, 404);
  if (!getIMessageService().responder.cancel(id, "cancelled by owner")) return c.json({ error: `entry is ${e.status}, not pending or drafted`, entry: e }, 409);
  return c.json({ ok: true, entry: getLog(id) });
});

/** Approve a queued auto-send: send it now (kill switch re-checked). */
r.post("/pending/:logId/send-now", async (c) => {
  const res = await getIMessageService().responder.sendNow(c.req.param("logId"));
  if (!res.ok) return c.json({ error: res.error, ...(res.entry ? { entry: res.entry } : {}) }, res.code);
  return c.json({ ok: true, entry: res.entry });
});

const SendBody = z
  .object({
    who: z.string().min(1).max(200).optional(),
    handle: z.string().min(1).max(200).optional(),
    text: z.string().min(1).max(5000),
    chatGuid: z.string().min(1).max(300).optional(),
    service: z.enum(["auto", "imessage", "sms"]).optional(),
  })
  .strict()
  .refine((b) => [b.who, b.handle, b.chatGuid].filter(Boolean).length === 1, { message: "give exactly one of who, handle or chatGuid" });

r.post("/send", async (c) => {
  const parsed = SendBody.safeParse(await body(c));
  if (!parsed.success) return bad(c, parsed.error);
  const b = parsed.data;
  if (b.handle && !tryNormalizeHandle(b.handle)) return c.json({ error: `"${b.handle}" is not a phone number or email` }, 400);
  if (b.chatGuid && !/;\+;/.test(b.chatGuid)) return c.json({ error: `"${b.chatGuid}" is not a group chat GUID` }, 400);
  const res = await getIMessageService().textContact({ who: (b.who ?? b.handle ?? "")!, text: b.text, service: b.service, ...(b.chatGuid ? { chatGuid: b.chatGuid } : {}) });
  return c.json(res, res.status === "refused" ? 409 : 200);
});

// ---- status -------------------------------------------------------------------

r.get("/status", async (c) => {
  const s = getIMessageSettings();
  const mac = await macProbe();
  const now = Date.now();
  const hourAgo = now - 3600_000;
  return c.json({
    enabled: s.enabled,
    inbound: ((v) => v === true || v === "true")(repo.getSetting<unknown>("channels.imessage.inbound", false)),
    ownerHandlesConfigured: s.ownerHandles.length,
    ...mac,
    counts: {
      contacts: listContacts().length,
      pending: countLog({ direction: "out", statuses: ["pending"] }),
      drafted: countLog({ direction: "out", statuses: ["drafted"] }),
      sentLastHour: countLog({ direction: "out", statuses: ["sent", "delivered"], since: hourAgo }),
      // Since midnight in the owner's timezone (setting `timezone`, else the daemon's zone).
      sentToday: countLog({ direction: "out", statuses: ["sent", "delivered"], since: startOfLocalDay(now, s.quietHours.timezone) }),
      inboundLastHour: countLog({ direction: "in", since: hourAgo }),
      failedLastHour: countLog({ direction: "out", statuses: ["failed"], since: hourAgo }),
    },
    pendingTimers: getIMessageService().responder.pendingIds().length,
  });
});

export default r;
