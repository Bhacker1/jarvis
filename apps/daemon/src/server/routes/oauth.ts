// `/oauth` — loopback OAuth callbacks for package connectors (Spotify PKCE) and
// the oauth-capable connector status list. Google keeps `/oauth/google/*` in
// routes/google.ts (mounted separately by app.ts).
import { Hono } from "hono";
import { spotifyExchangeCode } from "@jarvis/connectors";
import { hostLog, makeConnectorContext } from "../../core/host";
import * as repo from "../../db/repo";
import { setSecret } from "../../secrets";
import * as connectors from "../../connectors";

const r = new Hono();

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] || c);

/** Tiny result page. `title` is a trusted literal; `msg` is escaped. */
function page(title: string, msg: string, ok: boolean): string {
  return `<!doctype html><meta charset="utf-8"><title>JARVIS — ${esc(title)}</title>
<body style="font:16px system-ui;padding:2rem;background:#0b0f17;color:#e5e7eb;max-width:36rem;margin:3rem auto">
<h2 style="margin:0 0 .5rem">${ok ? "✅ " : ""}${esc(title)}</h2>
<p>${esc(msg)}</p>
<p style="opacity:.7">You can close this tab.${ok ? "" : " Then try the connection again from JARVIS."}</p>
<p><a style="color:#a5b4fc" href="/connectors/">Back to Connectors</a></p>
${ok ? "<script>setTimeout(()=>{try{window.close()}catch(e){}},1500)</script>" : ""}
</body>`;
}

r.get("/spotify/callback", async (c) => {
  const code = c.req.query("code");
  const state = c.req.query("state");
  const errParam = c.req.query("error");
  if (errParam) return c.html(page("Spotify login cancelled", errParam, false), 400);
  if (!code) return c.html(page("Invalid request", "Missing authorization code.", false), 400);
  const ctx = makeConnectorContext("spotify");
  try {
    const tokens = await spotifyExchangeCode(ctx, code, state);
    if (tokens.refreshToken) {
      setSecret("spotify.refreshToken", tokens.refreshToken);
      // The connector keeps a plaintext fallback in settings until the host persists the
      // secret; now that it is encrypted, drop the fallback.
      try {
        repo.setSetting("spotify.refreshToken", null);
      } catch {
        /* best effort */
      }
    }
    hostLog("oauth", "info", "spotify connected", { scopes: tokens.scope.split(" ").length, hasRefresh: !!tokens.refreshToken });
    connectors.noteOauthCompleted("spotify").catch(() => {});
    return c.html(page("Connected", "Spotify is linked to JARVIS.", true));
  } catch (e) {
    const msg = (e as Error).message;
    hostLog("oauth", "warn", "spotify callback failed", { error: msg });
    return c.html(page("Spotify connection failed", msg, false), 400);
  }
});

r.get("/status", async (c) => {
  try {
    return c.json(await connectors.listOauthStatus());
  } catch (e) {
    const err = e as Error & { status?: number };
    return c.json({ error: err.message }, err.status === 503 ? 503 : 500);
  }
});

export default r;
