// `/api/nodes` + the `/node/ws` upgrade (docs/CLOUD-SPEC.md "Hub routes").
//   GET  /api/nodes              — connected/known Macs + token list (hashes never leave the DB)
//   POST /api/nodes/tokens       — mint a node token (plaintext returned ONCE) + the exact install command
//   DELETE /api/nodes/tokens/:id — revoke; any node on that token is disconnected
//   GET  /node/ws                — node socket; NOT behind the UI cookie (app.ts mounts uiAuth on /api/* and
//                                  /ws only) — authenticated here by `Authorization: Bearer <node token>`,
//                                  still subject to the Funnel ingress guard + host allowlist.
import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { WSContext, WSEvents } from "hono/ws";
import { MintNodeTokenRequest, type MintNodeTokenResponse } from "@jarvis/shared";
import { checkIngress, isAllowedHost } from "../../core/ui-auth";
import { hostLog } from "../../core/host";
import * as nodes from "../../nodes";
import type { NodeSession } from "../../nodes";

const r = new Hono();
const SCOPE = "nodes.api";
const NODE_AUTH_VAR = "nodeAuth" as const;

async function jsonBody(c: Context): Promise<unknown> {
  try {
    const text = await c.req.text();
    if (!text.trim()) return {};
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** `ws(s)://<host>` as the node should reach this hub, derived from the request (proxy headers honoured). */
export function hubUrlFromRequest(headers: { host?: string | null; forwardedHost?: string | null; forwardedProto?: string | null }): string {
  const host = (headers.forwardedHost ?? headers.host ?? "127.0.0.1:4321").split(",")[0]!.trim();
  const proto = (headers.forwardedProto ?? "").split(",")[0]!.trim().toLowerCase();
  const secure = proto === "https" || proto === "wss" || /\.ts\.net$/i.test(host.replace(/:\d+$/, ""));
  return `${secure ? "wss" : "ws"}://${host}`;
}

/** The exact Mac command for `scripts/install-node-launchd.sh`. */
export function installCommand(hubUrl: string, token: string, name: string): string {
  return `bash scripts/install-node-launchd.sh --hub ${hubUrl} --token ${token} --name ${name}`;
}

r.get("/", (c) => c.json(nodes.listNodes()));

r.post("/tokens", async (c) => {
  const parsed = MintNodeTokenRequest.safeParse(await jsonBody(c));
  if (!parsed.success) return c.json({ error: "invalid body: expected {name}", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
  try {
    const { token, record } = nodes.mintNodeToken(parsed.data.name);
    const hubUrl = hubUrlFromRequest({ host: c.req.header("host"), forwardedHost: c.req.header("x-forwarded-host"), forwardedProto: c.req.header("x-forwarded-proto") });
    hostLog(SCOPE, "info", `node token "${record.name}" minted`, { id: record.id });
    const body: MintNodeTokenResponse = {
      token,
      tokenInfo: { id: record.id, name: record.name, createdAt: record.createdAt, lastUsedAt: null, online: false },
      install: installCommand(hubUrl, token, record.name),
      hubUrl,
    };
    return c.json(body, 201);
  } catch (e) {
    if (e instanceof nodes.NodeTokenNameTakenError) return c.json({ error: e.message }, 409);
    if (e instanceof TypeError) return c.json({ error: e.message }, 400);
    const message = e instanceof Error ? e.message : String(e);
    hostLog(SCOPE, "error", "mint failed", { error: message });
    return c.json({ error: message }, 500);
  }
});

r.delete("/tokens/:id", (c) => {
  const id = c.req.param("id");
  const rec = nodes.revokeNodeToken(id);
  if (!rec) return c.json({ error: `node token "${id}" not found` }, 404);
  const kicked = nodes.disconnectNodesWithToken(id);
  hostLog(SCOPE, "info", `node token "${rec.name}" revoked`, { id, disconnected: kicked });
  return c.json({ ok: true, id, name: rec.name, disconnected: kicked });
});

export default r;

// ---------------------------------------------------------------------------
// /node/ws
// ---------------------------------------------------------------------------

/**
 * Gate for the node socket: Funnel ingress refused, host allowlisted, and a valid
 * node token in `Authorization: Bearer`. Never the UI cookie — a browser must not
 * be able to pose as a Mac.
 */
export const nodeWsAuth: MiddlewareHandler = async (c, next) => {
  const ingress = checkIngress(c);
  if (!ingress.ok) return c.json({ error: ingress.error }, ingress.status);
  if (!isAllowedHost(c.req.header("host"))) return c.json({ error: "host not allowed" }, 403);
  const rec = nodes.authenticateNodeHeader(c.req.header("authorization"));
  if (!rec) return c.json({ error: "node token required (Authorization: Bearer <token>; mint one at POST /api/nodes/tokens)" }, 401);
  if (!nodes.getNodeRegistry()) return c.json({ error: "node registry not started" }, 503);
  c.set(NODE_AUTH_VAR as never, { tokenId: rec.id, tokenName: rec.name } as never);
  await next();
};

/** WS handlers for `upgradeWebSocket(nodeWsEvents)` (runs after nodeWsAuth). */
export function nodeWsEvents(c: Context): WSEvents<unknown> {
  const auth = c.get(NODE_AUTH_VAR as never) as nodes.NodeAuth | undefined;
  let session: NodeSession | null = null;
  return {
    onOpen(_evt, ws: WSContext<unknown>) {
      if (!auth) {
        ws.close(4401, "unauthenticated");
        return;
      }
      session = nodes.attachNodeSocket({ send: (d) => ws.send(d), close: (code, reason) => ws.close(code, reason) }, auth);
      if (!session) ws.close(1013, "node registry not started");
    },
    onMessage(evt) {
      if (!session) return;
      const data = evt.data;
      nodes.nodeSocketMessage(session, typeof data === "string" ? data : data instanceof ArrayBuffer ? new TextDecoder().decode(data) : String(data ?? ""));
    },
    onClose() {
      if (session) nodes.nodeSocketClosed(session);
      session = null;
    },
    onError() {
      if (session) nodes.nodeSocketClosed(session);
      session = null;
    },
  };
}
