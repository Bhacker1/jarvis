// `/api/tools` — catalogue with policy, per-tool policy overrides, direct calls
// (UI or internal token; approvals block inline), and the audit log (MK2-API).
import { Hono, type Context } from "hono";
import { z } from "zod";
import { ToolCallRequest } from "@jarvis/shared";
import type { Actor, Tool } from "@jarvis/core";
import * as repo from "../../db/repo";
import * as mk2 from "../../db/repo-mk2";
import { requireInternal } from "../../core/internal-token";
import { systemActor, userActor } from "../../core/host";
import { executeTool, getToolRegistry, listBridgeToolRows, listToolRows, toolRow, turnScope } from "../../agent";
import { redactToolCall } from "../../agent/redact";

const r = new Hono();

const PolicyBody = z.object({ policy: z.enum(["auto", "ask", "deny"]).nullable() });

async function jsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

// `?bridge=1` (the claude-cli MCP bridge): rows scoped to the turn running on the
// X-Jarvis-Conversation conversation, with deferred-loading metadata (alwaysLoad, guidance).
r.get("/", (c) => {
  if (/^(1|true)$/i.test(c.req.query("bridge") ?? "")) {
    return c.json({ tools: listBridgeToolRows(c.req.header("X-Jarvis-Conversation")?.trim() || null) });
  }
  return c.json({ tools: listToolRows() });
});

r.get("/calls", (c) => {
  const limit = Math.min(1000, Math.max(1, Number(c.req.query("limit") ?? 100) || 100));
  const toolName = c.req.query("toolName")?.trim() || undefined;
  const errorsOnly = /^(1|true|yes)$/i.test(c.req.query("errorsOnly") ?? "");
  const sinceRaw = c.req.query("since");
  const since = sinceRaw ? Number(sinceRaw) : undefined;
  // Inputs are stored in full for audit; over the API, secret-looking values are masked (same as GET /api/mcp).
  return c.json(mk2.listToolCalls({ limit, toolName, errorsOnly, since: Number.isFinite(since) ? since : undefined }).map(redactToolCall));
});

/** Resolve who is calling: internal token → system/protocol; otherwise the same-origin UI. */
function resolveActor(c: Context): { actor: Actor; toolFilter?: (tool: Tool) => boolean } | { error: string; status: 401 | 404 } {
  const auth = requireInternal(c);
  if (!auth) {
    const hasToken = !!(c.req.header("X-Jarvis-Internal") || c.req.header("Authorization"));
    if (hasToken) return { error: "invalid internal token", status: 401 };
    return { actor: userActor("web") };
  }
  if (auth.kind === "boot") {
    // The MCP bridge (claude-cli provider) tags calls with the conversation it serves, so
    // approvals and tool results stream into that chat instead of vanishing as "system".
    const conv = c.req.header("X-Jarvis-Conversation")?.trim();
    if (conv) {
      // A turn running on that conversation: act as it (a pulse turn's stay_quiet / notify
      // must land on that pulse) and only within its tool scope.
      const scope = turnScope(conv);
      if (scope) return { actor: scope.actor, ...(scope.toolFilter ? { toolFilter: scope.toolFilter } : {}) };
      if (mk2.getConversation(conv)) return { actor: { kind: "agent", conversationId: conv, turnId: `cli_${Date.now()}` } };
    }
    return { actor: systemActor };
  }
  const run = mk2.getProtocolRun(auth.runId);
  if (!run) return { error: `protocol run ${auth.runId} not found`, status: 404 };
  // A run token outlives its run by up to timeoutMs+60s (runner.ts) and may have leaked into
  // the run log via a script's stdout; it is only a credential while the run is in flight.
  if (run.status !== "running") return { error: `protocol run ${auth.runId} is ${run.status}, not running`, status: 401 };
  return { actor: { kind: "protocol", protocolId: run.protocolId, runId: run.id } };
}

r.post("/call", async (c) => {
  const parsed = ToolCallRequest.safeParse(await jsonBody(c));
  if (!parsed.success) {
    return c.json({ error: "invalid body", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
  }
  const who = resolveActor(c);
  if ("error" in who) return c.json({ error: who.error }, who.status);
  const registry = getToolRegistry();
  if (!registry) return c.json({ error: "tool registry not started" }, 503);
  const { name, input, channel } = parsed.data;
  if (!registry.has(name)) return c.json({ error: `unknown tool "${name}"` }, 404);
  const tool = registry.get(name)!;
  if (who.toolFilter && !who.toolFilter(tool)) return c.json({ error: `tool "${name}" is not available in this turn` }, 403);

  // Blocks while an approval is pending (bounded by approvals.timeoutMin inside the executor).
  const result = await executeTool(name, input ?? {}, who.actor, channel ?? "web", { signal: c.req.raw.signal });
  return c.json({
    content: result.content,
    isError: !!result.isError,
    summary: result.summary ?? "",
    ...(result.approvalId ? { approvalId: result.approvalId } : {}),
    ...(result.decision ? { decision: result.decision } : {}),
  });
});

r.put("/:name/policy", async (c) => {
  const name = c.req.param("name");
  const registry = getToolRegistry();
  const tool = registry?.get(name);
  if (!registry || !tool) return c.json({ error: `unknown tool "${name}"` }, 404);
  const parsed = PolicyBody.safeParse(await jsonBody(c));
  if (!parsed.success) {
    return c.json({ error: "invalid body", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
  }
  // null clears the override (the settings module has no delete; null reads as "unset").
  repo.setSetting(`policy.${name}`, parsed.data.policy);
  return c.json(toolRow(registry, tool));
});

r.get("/:name", (c) => {
  const name = c.req.param("name");
  const registry = getToolRegistry();
  const tool = registry?.get(name);
  if (!registry || !tool) return c.json({ error: `unknown tool "${name}"` }, 404);
  return c.json(toolRow(registry, tool));
});

export default r;
