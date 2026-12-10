import { Hono } from "hono";
import {
  googleStatus,
  setGoogleConfig,
  disconnectGoogle,
  authUrl,
  exchangeCode,
  schoolGoogleAuthUrl,
  type GoogleAccountId,
  gmailCreateDraft,
  calendarListEvents,
} from "../../integrations/google";
import { uuid } from "../../util/ids";
import * as connectors from "../../connectors";
import { completeSchoolGoogleConnect, failSchoolGoogleConnect } from "../../school";

// CSRF state for the OAuth round-trip (small in-memory map). The value is the
// account slot the flow was STARTED for: the callback trusts only this record,
// never a query parameter, to decide which slot receives the tokens.
const pendingStates = new Map<string, GoogleAccountId>();

/** Test hook. */
export function pendingOauthStatesForTests(): Map<string, GoogleAccountId> {
  return pendingStates;
}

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

// `?account=school` starts the read-only Classroom flow for the School module's
// own Google account slot; anything else is the personal connection.
googleOauth.get("/start", (c) => {
  const account: GoogleAccountId = c.req.query("account") === "school" ? "school" : "personal";
  try {
    const state = uuid();
    pendingStates.set(state, account);
    return c.redirect(account === "school" ? schoolGoogleAuthUrl(state) : authUrl(state));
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
  const account = state ? pendingStates.get(state) : undefined;
  // `title` is always a trusted literal; `msg` may contain untrusted text → escape.
  const page = (title: string, msg: string) =>
    c.html(`<body style="font:16px system-ui;padding:2rem;background:#0b0f17;color:#e5e7eb">
      <h2>${title}</h2><p>${esc(msg)}</p><p><a style="color:#a5b4fc" href="/settings/">Back to JARVIS settings</a></p>
      <script>setTimeout(()=>{location.href='/settings/'},2500)</script></body>`);

  if (account === "school") {
    // School flow: same CSRF rule (known, single-use state), its own slot, back to the School page.
    const schoolPage = (title: string, msg: string) =>
      c.html(`<body style="font:16px system-ui;padding:2rem;background:#0b0f17;color:#e5e7eb">
        <h2>${title}</h2><p>${esc(msg)}</p><p><a style="color:#a5b4fc" href="/school/">Back to School</a></p>
        <script>setTimeout(()=>{location.href='/school/'},${errParam || !code ? 8000 : 2500})</script></body>`);
    pendingStates.delete(state!);
    if (errParam) return schoolPage("School Google sign-in did not finish", failSchoolGoogleConnect(errParam, c.req.query("error_description")));
    if (!code) return schoolPage("Invalid request", "Missing authorization code.");
    try {
      await completeSchoolGoogleConnect(code);
      return schoolPage("✅ School Google connected", "Reading your Classroom courses now. You can close this tab. Redirecting…");
    } catch (e) {
      return schoolPage("Connection failed", (e as Error).message);
    }
  }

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
