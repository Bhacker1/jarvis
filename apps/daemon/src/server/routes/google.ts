import { Hono } from "hono";
import {
  googleStatus,
  setGoogleConfig,
  disconnectGoogle,
  authUrl,
  exchangeCode,
  gmailCreateDraft,
  calendarListEvents,
} from "../../integrations/google";
import { uuid } from "../../util/ids";
import * as connectors from "../../connectors";

// CSRF state for the OAuth round-trip (small in-memory set).
const pendingStates = new Set<string>();

// Escape untrusted text before interpolating into the OAuth result pages
// (the `error`/`error_description` come from the redirect query string).
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] || c);

// Mounted at /api/google
export const googleApi = new Hono();

googleApi.get("/status", (c) => c.json(googleStatus()));

googleApi.post("/config", async (c) => {
  const b = await c.req.json().catch(() => null);
  if (!b?.clientId || !b?.clientSecret) return c.json({ error: "clientId and clientSecret required" }, 400);
  setGoogleConfig(b.clientId, b.clientSecret);
  return c.json(googleStatus());
});

googleApi.post("/disconnect", (c) => {
  disconnectGoogle();
  // Re-status + broadcast so the Connectors page and event sources see the change.
  connectors.noteOauthCompleted("google").catch(() => {});
  return c.json(googleStatus());
});

googleApi.get("/events", async (c) => {
  try {
    return c.json(await calendarListEvents(10));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

googleApi.post("/draft", async (c) => {
  const b = await c.req.json().catch(() => null);
  if (!b?.to || !b?.subject || !b?.body) return c.json({ error: "to, subject, body required" }, 400);
  try {
    const id = await gmailCreateDraft(b.to, b.subject, b.body);
    return c.json({ ok: true, draftId: id });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

// Mounted at /oauth/google
export const googleOauth = new Hono();

googleOauth.get("/start", (c) => {
  try {
    const state = uuid();
    pendingStates.add(state);
    return c.redirect(authUrl(state));
  } catch (e) {
    return c.html(`<body style="font:16px system-ui;padding:2rem;background:#0b0f17;color:#fff">
      <h3>Can't start Google sign-in</h3><p>${esc((e as Error).message)}</p>
      <p>Add your Google OAuth client ID + secret in Settings first.</p></body>`);
  }
});

googleOauth.get("/callback", async (c) => {
  const code = c.req.query("code");
  const state = c.req.query("state");
  const errParam = c.req.query("error");
  // `title` is always a trusted literal; `msg` may contain untrusted text → escape.
  const page = (title: string, msg: string) =>
    c.html(`<body style="font:16px system-ui;padding:2rem;background:#0b0f17;color:#e5e7eb">
      <h2>${title}</h2><p>${esc(msg)}</p><p><a style="color:#a5b4fc" href="/settings/">Back to JARVIS settings</a></p>
      <script>setTimeout(()=>{location.href='/settings/'},2500)</script></body>`);
  if (errParam) return page("Google sign-in cancelled", errParam);
  if (!code || !state || !pendingStates.has(state)) return page("Invalid request", "Missing or expired state.");
  pendingStates.delete(state);
  try {
    await exchangeCode(code);
    connectors.noteOauthCompleted("google").catch(() => {});
    return page("✅ Google connected", "You can close this tab. Redirecting…");
  } catch (e) {
    return page("Connection failed", (e as Error).message);
  }
});
