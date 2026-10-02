// `/api/approvals` — pending + recent approvals, resolve by id or 4-char code (MK2-API).
import { Hono, type Context } from "hono";
import { z } from "zod";
import * as mk2 from "../../db/repo-mk2";
import { getApprovalBroker, resolveApproval } from "../../agent";
import { redactApproval } from "../../agent/redact";

const r = new Hono();

/** Accepts both the shared `approve|deny` wording and the API doc's `approved|denied`. */
const ResolveBody = z.object({
  decision: z.enum(["approve", "deny", "approved", "denied"]),
  via: z.string().min(1).max(80).optional(),
});

async function jsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

r.get("/", (c) => {
  const limit = Math.min(500, Math.max(1, Number(c.req.query("limit") ?? 50) || 50));
  const pending = getApprovalBroker().listPending().map(redactApproval);
  const recent = mk2.listApprovals(limit + pending.length).filter((a) => a.status !== "pending").slice(0, limit).map(redactApproval);
  return c.json({ pending, recent });
});

r.get("/:id", (c) => {
  const a = mk2.getApproval(c.req.param("id")) ?? mk2.getPendingApprovalByCode(c.req.param("id"));
  if (!a) return c.json({ error: "approval not found" }, 404);
  return c.json(redactApproval(a));
});

r.post("/:idOrCode/resolve", async (c) => {
  const idOrCode = c.req.param("idOrCode");
  const parsed = ResolveBody.safeParse(await jsonBody(c));
  if (!parsed.success) {
    return c.json({ error: "invalid body", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
  }
  const decision = parsed.data.decision.startsWith("approve") ? "approved" : "denied";
  const resolved = await resolveApproval(idOrCode, decision, parsed.data.via ?? "web");
  if (!resolved) {
    const existing = mk2.getApproval(idOrCode);
    if (existing) return c.json({ error: `approval is already ${existing.status}`, approval: redactApproval(existing) }, 409);
    return c.json({ error: "no pending approval matches that id or code" }, 404);
  }
  return c.json(redactApproval(resolved));
});

export default r;
