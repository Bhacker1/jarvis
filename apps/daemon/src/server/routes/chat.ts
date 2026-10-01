import { Hono } from "hono";
import * as repo from "../../db/repo";
import { runChatTurn, chatPreflight, isChatBusy, cancelChat } from "../../brain";

const r = new Hono();

r.get("/sessions", (c) => c.json(repo.listChatSessions()));

r.post("/sessions", (c) => c.json(repo.createChatSession(), 201));

r.get("/:id", (c) => {
  const id = c.req.param("id");
  const session = repo.getChatSession(id);
  if (!session) return c.json({ error: "not found" }, 404);
  return c.json({
    session: { id: session.id, title: session.title, createdAt: session.createdAt },
    messages: repo.listChatMessages(id),
    busy: isChatBusy(id),
  });
});

r.post("/:id/message", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  if (!body?.text || typeof body.text !== "string") return c.json({ error: "text required" }, 400);
  const pre = chatPreflight(id);
  if (!pre.ok) return c.json({ error: pre.reason }, (pre.code ?? 400) as 400 | 404 | 409 | 503);
  // Fire-and-stream: the reply streams over WS on the chat:<id> channel.
  runChatTurn(id, body.text).catch(() => {});
  return c.json({ ok: true }, 202);
});

r.post("/:id/cancel", (c) => {
  cancelChat(c.req.param("id"));
  return c.json({ ok: true });
});

r.patch("/:id", async (c) => {
  const id = c.req.param("id");
  if (!repo.getChatSession(id)) return c.json({ error: "not found" }, 404);
  const body = await c.req.json().catch(() => ({}));
  if (typeof body.title === "string" && body.title.trim()) repo.setChatTitle(id, body.title.trim());
  const s = repo.getChatSession(id)!;
  return c.json({ id: s.id, title: s.title, createdAt: s.createdAt });
});

r.delete("/:id", (c) => {
  const id = c.req.param("id");
  if (!repo.getChatSession(id)) return c.json({ error: "not found" }, 404);
  if (isChatBusy(id)) return c.json({ error: "session is busy" }, 409);
  repo.deleteChatSession(id);
  return c.json({ ok: true });
});

export default r;
