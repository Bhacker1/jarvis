import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { createBunWebSocket } from "hono/bun";
import type { ServerWebSocket } from "bun";
import { ClientMessage } from "@jarvis/shared";
import { UI_DIST, VERSION } from "../config";
import * as repo from "../db/repo";
import * as orch from "../orchestrator";
import { hub, type Conn } from "./ws";
import { resolveStaticFile, mimeFor } from "./static";
import * as mk2 from "../db/repo-mk2";
import { checkTailnetUser, funnelIngressGuard, isAllowlistedOrigin, setProtocolRunStatusLookup, uiAuth, uiCookieHeader, UI_HEADER } from "../core/ui-auth";

import systemRouter from "./routes/system";
import projectsRouter from "./routes/projects";
import jobsRouter from "./routes/jobs";
import pushRouter from "./routes/push";
import tasksRouter from "./routes/tasks";
import settingsRouter from "./routes/settings";
import chatRouter from "./routes/chat";
import businessRouter from "./routes/business";
import briefingRouter from "./routes/briefing";
import healthRouter from "./routes/health";
import { googleApi, googleOauth } from "./routes/google";
import agentRouter from "./routes/agent";
import toolsRouter from "./routes/tools";
import approvalsRouter from "./routes/approvals";
import memoryRouter from "./routes/memory";
import knowledgeRouter from "./routes/knowledge";
import pulseRouter from "./routes/pulse";
import protocolsRouter from "./routes/protocols";
import connectorsRouter from "./routes/connectors";
import channelsRouter from "./routes/channels";
import mcpRouter from "./routes/mcp";
import oauthRouter from "./routes/oauth";
import voiceRouter from "./routes/voice";
import callsRouter from "./routes/calls";
import presenceRouter from "./routes/presence";
import imessageRouter from "./routes/imessage";
import schoolRouter from "./routes/school";
import nodesRouter, { nodeWsAuth, nodeWsEvents } from "./routes/nodes";

const { upgradeWebSocket, websocket } = createBunWebSocket<ServerWebSocket>();

export const app = new Hono();

// No wildcard CORS: the UI is same-origin. Only operator-allowlisted dev origins
// (JARVIS_ALLOWED_ORIGINS) get CORS headers, and every /api + /ws request must
// pass the Host/Origin/UI-token gate (core/ui-auth.ts). Preflights are answered first.
app.use(
  "/api/*",
  cors({
    origin: (origin) => (isAllowlistedOrigin(origin) ? origin : null),
    allowHeaders: ["Content-Type", "Authorization", "X-Jarvis-Internal", UI_HEADER],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    credentials: true,
  }),
);
// Public (Funnel) ingress may only reach /hooks/*; everything else is tailnet/loopback only.
app.use("*", funnelIngressGuard);
// Protocol-run tokens may only call tools while their run is in flight (core/ui-auth.ts).
setProtocolRunStatusLookup((runId) => mk2.getProtocolRun(runId)?.status ?? null);
app.use("/api/*", uiAuth);
app.use("/ws", uiAuth);
app.get("/health", (c) => c.text("ok"));

app.route("/api/system", systemRouter);
app.route("/api/projects", projectsRouter);
app.route("/api/jobs", jobsRouter);
app.route("/api/push", pushRouter);
app.route("/api/tasks", tasksRouter);
app.route("/api/settings", settingsRouter);
app.route("/api/chat", chatRouter);
app.route("/api", businessRouter); // /api/contacts, /api/deals
app.route("/api/briefing", briefingRouter);
app.route("/api/health", healthRouter);
app.route("/api/google", googleApi);
app.route("/oauth/google", googleOauth);
// --- Mark II ---------------------------------------------------------------
app.route("/api/agent", agentRouter);
app.route("/api/tools", toolsRouter);
app.route("/api/approvals", approvalsRouter);
app.route("/api/memory", memoryRouter);
app.route("/api/knowledge", knowledgeRouter);
app.route("/api/pulse", pulseRouter);
app.route("/api/protocols", protocolsRouter);
app.route("/api/connectors", connectorsRouter);
app.route("/api/channels", channelsRouter);
app.route("/api/mcp", mcpRouter);
app.route("/api/voice", voiceRouter);
app.route("/api/calls", callsRouter);
app.route("/api/presence", presenceRouter);
app.route("/api/imessage", imessageRouter); // owner-only; protocol tokens 403 (docs/IMESSAGE.md)
app.route("/api/school", schoolRouter); // Classroom + PowerSchool (docs/SCHOOL.md)
app.route("/api/nodes", nodesRouter); // hub ⇄ Mac node tokens + list (CLOUD-SPEC "Hub routes")
app.route("/oauth", oauthRouter); // /oauth/spotify/callback etc. (google keeps its own router above)

// --- realtime hub --------------------------------------------------------
app.get(
  "/ws",
  upgradeWebSocket(() => {
    let conn: Conn | null = null;
    return {
      onOpen(_evt, ws) {
        conn = hub.add(ws);
      },
      onMessage(evt, ws) {
        if (!conn) return;
        let data: unknown;
        try {
          data = JSON.parse(String(evt.data));
        } catch {
          return;
        }
        const parsed = ClientMessage.safeParse(data);
        if (!parsed.success) return;
        const m = parsed.data;
        switch (m.type) {
          case "subscribe": {
            hub.subscribe(conn, m.jobId);
            // Replay history so a reconnecting client/phone catches up.
            for (const ev of repo.listJobEvents(m.jobId, m.after ?? 0)) {
              hub.send(conn, { type: "job_event", event: ev });
            }
            break;
          }
          case "unsubscribe":
            hub.unsubscribe(conn, m.jobId);
            break;
          case "subscribe_global":
            hub.setGlobal(conn, true);
            break;
          case "job_input":
            try {
              orch.continueJob(m.jobId, m.text);
            } catch (e) {
              hub.send(conn, { type: "error", message: (e as Error).message });
            }
            break;
          case "ping":
            hub.send(conn, { type: "pong" });
            break;
        }
      },
      onClose() {
        if (conn) hub.remove(conn);
      },
    };
  }),
);

// --- Mac node socket (CLOUD-SPEC "Node protocol") --------------------------
// Deliberately outside the `/api/*` + `/ws` uiAuth mounts above: a node has no UI
// cookie. nodeWsAuth requires a valid node token (Bearer) and still applies the
// Funnel ingress guard + host allowlist, so this is not a weaker gate — a different one.
app.get("/node/ws", nodeWsAuth, upgradeWebSocket(nodeWsEvents));

// --- static Control Center UI (catch-all, registered LAST) ---------------
const uiExists = fs.existsSync(UI_DIST);

app.get("/*", async (c) => {
  // JARVIS_ALLOWED_TAILNET_USERS: a tailnet login outside the list gets no UI (and no cookie).
  const tailnet = checkTailnetUser(c);
  if (!tailnet.ok) return c.json({ error: tailnet.error }, tailnet.status);
  if (!uiExists) {
    c.header("Set-Cookie", uiCookieHeader());
    return c.html(
      `<!doctype html><meta charset=utf-8><title>JARVIS daemon</title>
       <body style="font:16px system-ui;max-width:40rem;margin:4rem auto;padding:0 1rem;color:#111">
       <h1>JARVIS daemon v${VERSION} is running</h1>
       <p>The Control Center UI has not been built yet. Build it with:</p>
       <pre style="background:#f4f4f5;padding:1rem;border-radius:8px">pnpm --filter @jarvis/control-center build</pre>
       <p>API is live at <code>/api/system</code>. WebSocket at <code>/ws</code>.</p>
       </body>`,
    );
  }
  const file = resolveStaticFile(UI_DIST, c.req.path);
  if (!file) {
    const nf = path.join(UI_DIST, "404.html");
    if (fs.existsSync(nf)) {
      return new Response(await fs.promises.readFile(nf), {
        status: 404,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    return c.text("Not found", 404);
  }
  const data = await fs.promises.readFile(file);
  const mime = mimeFor(file);
  const headers: Record<string, string> = { "Content-Type": mime, "Cache-Control": "no-store" };
  // The UI picks up its API token here (HttpOnly cookie, same-origin only).
  if (mime.startsWith("text/html")) headers["Set-Cookie"] = uiCookieHeader();
  return new Response(data, { headers });
});

export { websocket };
