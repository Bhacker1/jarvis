// `/api/protocols` — CRUD, status changes, run / dry-run, runs + cancel
// (MK2-API.md). Bodies validated with @jarvis/shared protocols.ts (after
// normalising model-friendly aliases); run progress on WS global `protocol_run`.
import { Hono, type Context } from "hono";
import { z } from "zod";
import { InstallCapabilityRequest, ProtocolPolicy, ProtocolRunStatus, ProtocolStatus, UpdateProtocolBody, type Protocol } from "@jarvis/shared";
import * as mk2 from "../../db/repo-mk2";
import { hostLog } from "../../core/host";
import { hub } from "../ws";
import {
  ProtocolBusyError,
  ProtocolNotFoundError,
  ProtocolStateError,
  ProtocolValidationError,
  activeRunFor,
  cancelRun,
  dryRun,
  getCapability,
  installCapability,
  listCapabilities,
  parseDefinition,
  parseTrigger,
  removeScriptDir,
  rollbackRun,
  startRun,
  waitForRun,
} from "../../protocols";

const r = new Hono();
const SCOPE = "protocols";

// ---------------------------------------------------------------------------
// schemas (bodies are normalised + validated in protocols/normalize.ts)
// ---------------------------------------------------------------------------

const CreateBody = z
  .object({
    name: z.string().min(1).max(120),
    goal: z.string().max(2000).default(""),
    kind: z.enum(["toolchain", "script"]).optional(),
    definition: z.unknown(),
    trigger: z.unknown().optional(),
    policy: ProtocolPolicy.default("ask"),
    status: ProtocolStatus.default("draft"),
    createdBy: z.enum(["agent", "user"]).default("user"),
    report: z.boolean().default(false),
  })
  .strict();

/** Shared with clients (@jarvis/shared UpdateProtocolBody) so the PATCH type matches what is accepted. */
const PatchBody = UpdateProtocolBody;

const StatusBody = z.object({ status: ProtocolStatus }).strict();
const RunBody = z.object({ event: z.record(z.unknown()).optional(), wait: z.boolean().optional() }).strict();
const DryRunBody = z.object({ event: z.record(z.unknown()).optional() }).strict();

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  const text = await c.req.text().catch(() => "");
  if (!text.trim()) return {};
  try {
    const raw = JSON.parse(text) as unknown;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
    return raw as Record<string, unknown>;
  } catch {
    return null;
  }
}

function issues(err: z.ZodError) {
  return err.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

function intParam(v: string | undefined, def: number, max: number): number {
  const n = Number.parseInt(v ?? "", 10);
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.min(n, max);
}

function withRunning(p: Protocol) {
  return { ...p, running: activeRunFor(p.id) };
}

/** Map module errors to HTTP. Returns null when `e` is not a known error. */
function errorResponse(c: Context, e: unknown): Response | null {
  if (e instanceof ProtocolValidationError) return c.json({ error: e.message, issues: e.issues }, 400);
  if (e instanceof ProtocolNotFoundError) return c.json({ error: e.message }, 404);
  if (e instanceof ProtocolBusyError) return c.json({ error: e.message, runId: e.runId }, 409);
  if (e instanceof ProtocolStateError) return c.json({ error: e.message }, 409);
  return null;
}

// ---------------------------------------------------------------------------
// runs (registered before /:id so "runs" is never taken as an id)
// ---------------------------------------------------------------------------

// GET /runs?limit=&protocolId=&status= → ProtocolRun[]
r.get("/runs", (c) => {
  const limit = intParam(c.req.query("limit"), 50, 500);
  const protocolId = c.req.query("protocolId")?.trim() || undefined;
  const statusRaw = c.req.query("status")?.trim();
  const status = statusRaw ? ProtocolRunStatus.safeParse(statusRaw) : null;
  if (status && !status.success) return c.json({ error: `invalid run status "${statusRaw}"` }, 400);
  return c.json(mk2.listProtocolRuns({ limit, protocolId, status: status?.success ? status.data : undefined }));
});

// GET /runs/:runId → ProtocolRun (with log)
r.get("/runs/:runId", (c) => {
  const run = mk2.getProtocolRun(c.req.param("runId"));
  if (!run) return c.json({ error: "run not found" }, 404);
  return c.json(run);
});

// POST /runs/:runId/cancel → {ok}
r.post("/runs/:runId/cancel", async (c) => {
  const runId = c.req.param("runId");
  const run = mk2.getProtocolRun(runId);
  if (!run) return c.json({ error: "run not found" }, 404);
  if (run.status !== "running" && run.status !== "queued") return c.json({ error: `run is already ${run.status}` }, 409);
  if (!cancelRun(runId)) {
    // Not tracked in this process (e.g. left over from a crash): close it out.
    const fixed = mk2.finishProtocolRun(runId, { status: "cancelled", error: "cancelled (run was not active in this daemon)" });
    if (fixed) hub.global("protocol_run", fixed);
    return c.json({ ok: true, run: fixed });
  }
  const settled = await waitForRun(runId, 3_000);
  return c.json({ ok: true, run: settled ?? mk2.getProtocolRun(runId) });
});

// POST /runs/:runId/rollback → ProtocolRollbackResult (replays the recorded undo plan)
r.post("/runs/:runId/rollback", async (c) => {
  try {
    const res = await rollbackRun(c.req.param("runId"));
    return c.json(res, res.failed ? 207 : 200);
  } catch (e) {
    return errorResponse(c, e) ?? c.json({ error: (e as Error).message }, 500);
  }
});

// ---------------------------------------------------------------------------
// capability library (registered before /:id)
// ---------------------------------------------------------------------------

// GET /library → CapabilityTemplate[]
r.get("/library", (c) => c.json(listCapabilities()));

// POST /library/:id/install {params?} → 201 {protocol, touches, riskSummary}
r.post("/library/:id/install", async (c) => {
  const id = c.req.param("id");
  if (!getCapability(id)) return c.json({ error: `no capability template "${id}"` }, 404);
  const raw = await readJson(c);
  if (!raw) return c.json({ error: "body must be a JSON object" }, 400);
  const parsed = InstallCapabilityRequest.safeParse(raw);
  if (!parsed.success) return c.json({ error: "invalid body", issues: issues(parsed.error) }, 400);
  try {
    const res = installCapability(id, { params: parsed.data.params, createdBy: "user" });
    hostLog(SCOPE, "info", `capability "${id}" installed via API → ${res.protocol.id}`);
    hub.global("protocol_status", { protocol: res.protocol });
    return c.json({ ...res, protocol: withRunning(res.protocol) }, 201);
  } catch (e) {
    return errorResponse(c, e) ?? c.json({ error: (e as Error).message }, 500);
  }
});

// ---------------------------------------------------------------------------
// protocols
// ---------------------------------------------------------------------------

// GET /?status=active → Protocol[]
r.get("/", (c) => {
  const statusRaw = c.req.query("status")?.trim();
  const parsed = statusRaw ? ProtocolStatus.safeParse(statusRaw) : null;
  if (parsed && !parsed.success) return c.json({ error: `invalid status "${statusRaw}"` }, 400);
  const limit = intParam(c.req.query("limit"), 200, 1000);
  return c.json(mk2.listProtocols({ status: parsed?.success ? parsed.data : undefined, limit }).map(withRunning));
});

// POST / {name, goal, kind?, definition, trigger?, policy?, status?} → 201 Protocol
r.post("/", async (c) => {
  const raw = await readJson(c);
  if (!raw) return c.json({ error: "body must be a JSON object" }, 400);
  const parsed = CreateBody.safeParse(raw);
  if (!parsed.success) return c.json({ error: "invalid body", issues: issues(parsed.error) }, 400);
  const b = parsed.data;
  try {
    const definition = parseDefinition(b.definition, b.kind);
    const trigger = parseTrigger(b.trigger);
    if (b.kind && b.kind !== definition.kind) return c.json({ error: `kind "${b.kind}" does not match definition.kind "${definition.kind}"` }, 400);
    const protocol = mk2.createProtocol({ name: b.name, goal: b.goal, definition, trigger, policy: b.policy, status: b.status, createdBy: b.createdBy, report: b.report });
    hostLog(SCOPE, "info", `protocol created via API: "${protocol.name}" (${protocol.status})`);
    hub.global("protocol_status", { protocol });
    return c.json(withRunning(protocol), 201);
  } catch (e) {
    return errorResponse(c, e) ?? c.json({ error: (e as Error).message }, 500);
  }
});

// GET /:id → {protocol, runs}
r.get("/:id", (c) => {
  const id = c.req.param("id");
  const protocol = mk2.getProtocol(id);
  if (!protocol) return c.json({ error: "protocol not found" }, 404);
  const limit = intParam(c.req.query("limit"), 20, 200);
  return c.json({ protocol: withRunning(protocol), runs: mk2.listProtocolRuns({ protocolId: id, limit }), statusHistory: mk2.listProtocolStatusChanges(id) });
});

// PATCH /:id {name?, goal?, definition?, trigger?, policy?} → Protocol
r.patch("/:id", async (c) => {
  const id = c.req.param("id");
  const existing = mk2.getProtocol(id);
  if (!existing) return c.json({ error: "protocol not found" }, 404);
  const raw = await readJson(c);
  if (!raw) return c.json({ error: "body must be a JSON object" }, 400);
  const parsed = PatchBody.safeParse(raw);
  if (!parsed.success) return c.json({ error: "invalid body", issues: issues(parsed.error) }, 400);
  const b = parsed.data;
  try {
    const patch: Parameters<typeof mk2.updateProtocol>[1] = {};
    if (b.name !== undefined) patch.name = b.name;
    if (b.goal !== undefined) patch.goal = b.goal;
    if (b.policy !== undefined) patch.policy = b.policy;
    if (b.report !== undefined) patch.report = b.report;
    if (b.trigger !== undefined) patch.trigger = parseTrigger(b.trigger);
    if (b.definition !== undefined) {
      const def = parseDefinition(b.definition, b.kind ?? existing.kind);
      const prevMeta = (existing.definition.meta ?? {}) as Record<string, unknown>;
      patch.definition = { ...def, meta: { ...prevMeta, ...(def.meta ?? {}) } } as typeof def;
    } else if (b.kind !== undefined && b.kind !== existing.kind) {
      return c.json({ error: "changing kind requires a new definition" }, 400);
    }
    if (!Object.keys(patch).length) return c.json({ error: "nothing to update" }, 400);
    const updated = mk2.updateProtocol(id, patch);
    if (!updated) return c.json({ error: "protocol not found" }, 404);
    hub.global("protocol_status", { protocol: updated });
    return c.json(withRunning(updated));
  } catch (e) {
    return errorResponse(c, e) ?? c.json({ error: (e as Error).message }, 500);
  }
});

// DELETE /:id → {ok}
r.delete("/:id", async (c) => {
  const id = c.req.param("id");
  const existing = mk2.getProtocol(id);
  if (!existing) return c.json({ error: "protocol not found" }, 404);
  const active = activeRunFor(id);
  if (active) {
    cancelRun(active.runId);
    await waitForRun(active.runId, 3_000);
    // Deleting the rows + script dir under a run that ignores the abort would strand it; let the client retry.
    if (activeRunFor(id)?.runId === active.runId) return c.json({ error: "protocol has a run that is still cancelling; retry shortly", runId: active.runId }, 409);
  }
  const ok = mk2.deleteProtocol(id);
  if (ok) {
    removeScriptDir(id);
    hostLog(SCOPE, "info", `protocol deleted: "${existing.name}"`);
    hub.global("protocol_status", { protocol: { ...existing, status: "archived" }, deleted: true });
  }
  return c.json({ ok });
});

// POST /:id/status {status} → Protocol  (approve a debrief = active)
r.post("/:id/status", async (c) => {
  const id = c.req.param("id");
  const existing = mk2.getProtocol(id);
  if (!existing) return c.json({ error: "protocol not found" }, 404);
  const raw = await readJson(c);
  if (!raw) return c.json({ error: "body must be a JSON object" }, 400);
  const parsed = StatusBody.safeParse(raw);
  if (!parsed.success) return c.json({ error: "invalid body", issues: issues(parsed.error) }, 400);
  const status = parsed.data.status;
  if (status === "active") {
    // Never activate something the scheduler cannot run.
    try {
      parseTrigger(existing.trigger);
      parseDefinition(existing.definition, existing.kind);
    } catch (e) {
      return errorResponse(c, e) ?? c.json({ error: (e as Error).message }, 400);
    }
  }
  // Record the client so a status that changes "by itself" can be traced (Control Center vs curl vs app).
  const client = (c.req.header("User-Agent") ?? "unknown client").replace(/\s+/g, " ").slice(0, 120);
  const updated = mk2.setProtocolStatus(id, status, `api (${client})`);
  if (!updated) return c.json({ error: "protocol not found" }, 404);
  hostLog(SCOPE, "info", `protocol "${updated.name}" → ${updated.status} (api)`, { client });
  hub.global("protocol_status", { protocol: updated });
  return c.json(withRunning(updated));
});

// POST /:id/run {event?, wait?} → 202 ProtocolRun (200 with the finished run when wait=true)
r.post("/:id/run", async (c) => {
  const id = c.req.param("id");
  const raw = await readJson(c);
  if (!raw) return c.json({ error: "body must be a JSON object" }, 400);
  const parsed = RunBody.safeParse(raw);
  if (!parsed.success) return c.json({ error: "invalid body", issues: issues(parsed.error) }, 400);
  try {
    const { run, done } = startRun(id, { trigger: "manual", event: parsed.data.event });
    if (parsed.data.wait) {
      const finished = await Promise.race([done, new Promise<null>((res) => setTimeout(() => res(null), 10 * 60 * 1000))]);
      return c.json(finished ?? mk2.getProtocolRun(run.id) ?? run, finished ? 200 : 202);
    }
    return c.json(mk2.getProtocolRun(run.id) ?? run, 202);
  } catch (e) {
    return errorResponse(c, e) ?? c.json({ error: (e as Error).message }, 500);
  }
});

// POST /:id/dry-run {event?} → {protocolId, steps:[{id, tool, resolvedInput, risk?, policy?}]} | {protocolId, steps:[], script, timeoutMs}
r.post("/:id/dry-run", async (c) => {
  const id = c.req.param("id");
  const raw = await readJson(c);
  if (!raw) return c.json({ error: "body must be a JSON object" }, 400);
  const parsed = DryRunBody.safeParse(raw);
  if (!parsed.success) return c.json({ error: "invalid body", issues: issues(parsed.error) }, 400);
  try {
    const event = parsed.data.event ?? sampleEvent(id);
    return c.json(dryRun(id, event));
  } catch (e) {
    return errorResponse(c, e) ?? c.json({ error: (e as Error).message }, 500);
  }
});

/** A placeholder event so `{{event.*}}` templates render something readable in a dry run. */
function sampleEvent(protocolId: string): Record<string, unknown> {
  const p = mk2.getProtocol(protocolId);
  const type = p?.trigger.type === "event" ? p.trigger.eventType.replace(/\.\*$/, ".sample") : "manual.sample";
  return { id: "evt_sample", type, title: "Sample event (dry run)", source: "dry-run", at: Date.now(), data: {} };
}

export default r;
