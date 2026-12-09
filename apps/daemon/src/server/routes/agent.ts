// `/api/agent` — conversations, turns (202 + WS stream on `agent:<id>`), provider (MK2-API).
import { Hono } from "hono";
import { z } from "zod";
import { MAIN_CONVERSATION_ID, PULSE_CONVERSATION_ID, SendAgentMessageRequest } from "@jarvis/shared";
import { prefixedId } from "@jarvis/core";
import * as mk2 from "../../db/repo-mk2";
import { hostLog } from "../../core/host";
import {
  ConversationBusyError,
  cancelTurn,
  forgetConversationState,
  getProvider,
  getProviderInfo,
  isBusy,
  rebuildProvider,
  runAgentTurn,
} from "../../agent";

const r = new Hono();

const CreateBody = z.object({
  title: z.string().min(1).max(200).optional(),
  channelOrigin: z.string().min(1).max(40).optional(),
});
const PatchBody = z.object({ title: z.string().min(1).max(200).nullable() });

async function jsonBody(c: { req: { json(): Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

function invalid(c: import("hono").Context, err: z.ZodError) {
  return c.json({ error: "invalid body", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
}

// ---------------------------------------------------------------------------
// conversations
// ---------------------------------------------------------------------------

/** How long an unused, unnamed conversation stays in the list after it was created. */
const EMPTY_SHELL_GRACE_MS = 10 * 60_000;

r.get("/conversations", (c) => {
  mk2.getOrCreateMain();
  const limit = Math.min(200, Math.max(1, Number(c.req.query("limit") ?? 50) || 50));
  // "New" creates a conversation at once; one that was never used is an empty shell. It is
  // listed while fresh (so the click shows something), then left out. Nothing is deleted.
  const freshSince = Date.now() - EMPTY_SHELL_GRACE_MS;
  const list = mk2
    .listConversations(limit)
    .filter((cv) => cv.id === MAIN_CONVERSATION_ID || cv.id === PULSE_CONVERSATION_ID || (cv.messageCount ?? 0) > 0 || !!cv.title || cv.createdAt >= freshSince);
  // main first, then pulse, then by recency (listConversations already sorts by updatedAt).
  const rank = (id: string) => (id === MAIN_CONVERSATION_ID ? 0 : id === PULSE_CONVERSATION_ID ? 1 : 2);
  list.sort((a, b) => rank(a.id) - rank(b.id) || b.updatedAt - a.updatedAt);
  return c.json(list);
});

r.post("/conversations", async (c) => {
  const parsed = CreateBody.safeParse((await jsonBody(c)) ?? {});
  if (!parsed.success) return invalid(c, parsed.error);
  const conv = mk2.createConversation({ title: parsed.data.title ?? null, channelOrigin: parsed.data.channelOrigin ?? "web" });
  return c.json(conv, 201);
});

r.get("/conversations/:id", (c) => {
  const id = c.req.param("id");
  const conversation = id === MAIN_CONVERSATION_ID ? mk2.getOrCreateMain() : id === PULSE_CONVERSATION_ID ? mk2.getOrCreatePulseConversation() : mk2.getConversation(id);
  if (!conversation) return c.json({ error: "conversation not found" }, 404);
  const limit = Math.min(500, Math.max(1, Number(c.req.query("limit") ?? 80) || 80));
  return c.json({ conversation, messages: mk2.listMessages(id, limit), busy: isBusy(id) });
});

r.post("/conversations/:id/message", async (c) => {
  const id = c.req.param("id");
  const conversation = id === MAIN_CONVERSATION_ID ? mk2.getOrCreateMain() : id === PULSE_CONVERSATION_ID ? mk2.getOrCreatePulseConversation() : mk2.getConversation(id);
  if (!conversation) return c.json({ error: "conversation not found" }, 404);
  const parsed = SendAgentMessageRequest.safeParse(await jsonBody(c));
  if (!parsed.success) return invalid(c, parsed.error);
  if (isBusy(id)) return c.json({ error: "conversation is busy; cancel the running turn first" }, 409);

  const turnId = prefixedId("turn", Date.now());
  const { text, images, channel } = parsed.data;
  // Fire and forget: progress streams on WS channel `agent:<id>`.
  runAgentTurn({ conversationId: id, input: { text, images }, channel: channel ?? "web", turnId }).catch((e) => {
    if (e instanceof ConversationBusyError) return;
    hostLog("agent", "error", "turn failed to start", { error: e, conversationId: id });
  });
  return c.json({ turnId }, 202);
});

r.post("/conversations/:id/cancel", (c) => {
  const id = c.req.param("id");
  if (!mk2.getConversation(id)) return c.json({ error: "conversation not found" }, 404);
  return c.json({ ok: cancelTurn(id) });
});

r.patch("/conversations/:id", async (c) => {
  const id = c.req.param("id");
  if (!mk2.getConversation(id)) return c.json({ error: "conversation not found" }, 404);
  const parsed = PatchBody.safeParse(await jsonBody(c));
  if (!parsed.success) return invalid(c, parsed.error);
  mk2.setConversationTitle(id, parsed.data.title);
  return c.json(mk2.getConversation(id));
});

r.delete("/conversations/:id", (c) => {
  const id = c.req.param("id");
  if (!mk2.getConversation(id)) return c.json({ error: "conversation not found" }, 404);
  cancelTurn(id);
  const ok = mk2.deleteConversation(id); // main/pulse are cleared, not deleted
  if (ok) forgetConversationState(id);
  return c.json({ ok });
});

// ---------------------------------------------------------------------------
// provider
// ---------------------------------------------------------------------------

r.get("/provider", (c) => c.json(getProviderInfo()));

r.post("/provider/test", async (c) => {
  // Pick up a freshly pasted key / changed preference before testing.
  try {
    rebuildProvider();
  } catch (e) {
    return c.json({ ok: false, detail: `provider selection failed: ${(e as Error).message}` });
  }
  const provider = getProvider();
  const info = getProviderInfo();
  if (!info.ready) return c.json({ ok: false, detail: info.detail ?? "provider not ready", provider: info });
  const started = Date.now();
  try {
    const out = await provider.complete({
      prompt: "Reply with exactly one word: ready",
      maxTokens: 16,
      signal: AbortSignal.timeout(60_000),
    });
    const latencyMs = Date.now() - started;
    const text = (out.text ?? "").trim();
    return c.json({ ok: true, detail: `${info.label}${info.model ? ` (${info.model})` : ""} answered in ${latencyMs} ms: "${text.slice(0, 80)}"`, latencyMs, provider: info });
  } catch (e) {
    return c.json({ ok: false, detail: (e as Error)?.message ?? String(e), latencyMs: Date.now() - started, provider: info });
  }
});

export default r;
