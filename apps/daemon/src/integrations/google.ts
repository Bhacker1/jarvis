import type { GoogleStatus, CalendarEvent } from "@jarvis/shared";
import { PORT } from "../config";
import { getSecret, setSecret } from "../secrets";
import { getSetting, setSetting } from "../db/repo";

// Minimal Google OAuth (loopback / installed-app flow) + Gmail draft + Calendar
// read, implemented directly over fetch (no googleapis dependency). The daemon
// uses its OWN OAuth client — the account-level Claude.ai MCPs aren't reachable
// headlessly.
const SCOPES = [
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/userinfo.email",
];
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

let accessToken: string | null = null;
let accessExpiry = 0;

function secretOr(key: string): string | null {
  const v = getSecret(key);
  return v && v.length ? v : null;
}

export function redirectUri(): string {
  return `http://127.0.0.1:${PORT}/oauth/google/callback`;
}

export function setGoogleConfig(clientId: string, clientSecret: string) {
  setSecret("google_client_id", clientId.trim());
  setSecret("google_client_secret", clientSecret.trim());
}

export function googleStatus(): GoogleStatus {
  return {
    configured: !!secretOr("google_client_id") && !!secretOr("google_client_secret"),
    connected: !!secretOr("google_refresh_token"),
    email: getSetting<string | null>("google_email", null),
    scopes: SCOPES,
  };
}

export function authUrl(state: string): string {
  const clientId = secretOr("google_client_id");
  if (!clientId) throw new Error("Google client not configured");
  const p = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    state,
  });
  return `${AUTH_ENDPOINT}?${p.toString()}`;
}

export async function exchangeCode(code: string) {
  const clientId = secretOr("google_client_id");
  const clientSecret = secretOr("google_client_secret");
  if (!clientId || !clientSecret) throw new Error("Google client not configured");
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri(),
    grant_type: "authorization_code",
  });
  const r = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const j: any = await r.json();
  if (!r.ok) throw new Error(j.error_description || j.error || "token exchange failed");
  if (j.refresh_token) setSecret("google_refresh_token", j.refresh_token);
  accessToken = j.access_token;
  accessExpiry = Date.now() + (j.expires_in - 60) * 1000;
  try {
    const me: any = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { authorization: `Bearer ${accessToken}` },
    }).then((res) => res.json());
    if (me.email) setSetting("google_email", me.email);
  } catch {
    /* email is best-effort */
  }
}

export function disconnectGoogle() {
  setSecret("google_refresh_token", "");
  setSetting("google_email", null);
  accessToken = null;
  accessExpiry = 0;
}

async function getAccessToken(): Promise<string> {
  if (accessToken && Date.now() < accessExpiry) return accessToken;
  const refreshToken = secretOr("google_refresh_token");
  if (!refreshToken) throw new Error("Google not connected");
  const clientId = secretOr("google_client_id");
  const clientSecret = secretOr("google_client_secret");
  if (!clientId || !clientSecret) throw new Error("Google client not configured");
  const body = new URLSearchParams({
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: "refresh_token",
  });
  const r = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const j: any = await r.json();
  if (!r.ok) throw new Error(j.error_description || "token refresh failed");
  accessToken = j.access_token;
  accessExpiry = Date.now() + (j.expires_in - 60) * 1000;
  return accessToken!;
}

function base64url(s: string): string {
  return Buffer.from(s).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Create a Gmail DRAFT (never auto-sends). Returns the draft id. */
export async function gmailCreateDraft(to: string, subject: string, body: string): Promise<string> {
  const token = await getAccessToken();
  const raw = base64url(
    [`To: ${to}`, `Subject: ${subject}`, "Content-Type: text/plain; charset=UTF-8", "", body].join("\r\n"),
  );
  const r = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/drafts", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ message: { raw } }),
  });
  const j: any = await r.json();
  if (!r.ok) throw new Error(j.error?.message || "gmail draft failed");
  return j.id;
}

export async function calendarListEvents(maxResults = 10): Promise<CalendarEvent[]> {
  const token = await getAccessToken();
  const p = new URLSearchParams({
    timeMin: new Date().toISOString(),
    maxResults: String(maxResults),
    singleEvents: "true",
    orderBy: "startTime",
  });
  const r = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/primary/events?${p.toString()}`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  const j: any = await r.json();
  if (!r.ok) throw new Error(j.error?.message || "calendar list failed");
  return (j.items || []).map((e: any) => ({
    id: e.id,
    summary: e.summary || "(no title)",
    start: e.start?.dateTime || e.start?.date || null,
    end: e.end?.dateTime || e.end?.date || null,
    location: e.location || null,
  }));
}
