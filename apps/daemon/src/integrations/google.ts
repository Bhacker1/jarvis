import type { GoogleStatus, CalendarEvent } from "@jarvis/shared";
import { PORT } from "../config";
import { getSecret, setSecret } from "../secrets";
import { getSetting, setSetting } from "../db/repo";

// Minimal Google OAuth (loopback / installed-app flow) + Gmail, Calendar, Drive
// and Sheets, implemented directly over fetch (no googleapis dependency). The
// daemon uses its OWN OAuth client — the account-level Claude.ai MCPs aren't
// reachable headlessly.
//
// Mark II widened the scope set (gmail read/send, calendar write, drive read,
// sheets). A refresh token obtained under the Mark I scopes keeps working for
// the Mark I calls; `googleStatus().needsReconsent` tells the UI to offer a
// re-connect so the new tools unlock.
const SCOPES = [
  // Mark I
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/userinfo.email",
  // Mark II
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/spreadsheets",
];
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const CALENDAR = "https://www.googleapis.com/calendar/v3";
const DRIVE = "https://www.googleapis.com/drive/v3";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";

/** Upper bound on text handed back from Drive/Gmail bodies (model context budget). */
export const GOOGLE_TEXT_CAP = 100_000;

// ---------------------------------------------------------------------------
// account slots
// ---------------------------------------------------------------------------
// One OAuth client, several independent Google accounts. Each slot has its own
// refresh token (secret), granted-scope / e-mail / auth-error settings and its
// own in-memory access-token cache, so connecting or losing one account never
// touches another. "personal" is the original Gmail/Calendar/Drive/Sheets
// connection; "school" is the read-only Google Classroom account of the School
// module (docs/SCHOOL.md). The token code below is shared by both.

export type GoogleAccountId = "personal" | "school";

/** Read-only Classroom scopes for the "School Google" slot. Never merged into SCOPES. */
export const SCHOOL_GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/classroom.courses.readonly",
  "https://www.googleapis.com/auth/classroom.coursework.me.readonly",
  "https://www.googleapis.com/auth/classroom.student-submissions.me.readonly",
  "https://www.googleapis.com/auth/userinfo.email",
];

interface GoogleAccountSlot {
  id: GoogleAccountId;
  scopes: readonly string[];
  /** Secret holding the refresh token ('' = not connected). */
  refreshTokenSecret: string;
  scopesSetting: string;
  emailSetting: string;
  /** Setting that holds Google's last permanent refusal of the refresh token (null when healthy). */
  authErrorSetting: string;
  /** Ask Google to fold earlier grants for this client into the new token (personal only). */
  includeGrantedScopes: boolean;
  /** Error text when a call needs this account and it is not connected. */
  notConnected: string;
  accessToken: string | null;
  accessExpiry: number;
  /** In-flight refresh shared by concurrent callers (batched Gmail fetches) so one expiry = one token exchange. */
  refreshing: Promise<string> | null;
}

const PERSONAL: GoogleAccountSlot = {
  id: "personal",
  scopes: SCOPES,
  refreshTokenSecret: "google_refresh_token",
  scopesSetting: "google_scopes",
  emailSetting: "google_email",
  authErrorSetting: "google_auth_error",
  includeGrantedScopes: true,
  notConnected: "Google not connected",
  accessToken: null,
  accessExpiry: 0,
  refreshing: null,
};

const SCHOOL: GoogleAccountSlot = {
  id: "school",
  scopes: SCHOOL_GOOGLE_SCOPES,
  refreshTokenSecret: "school_google_refresh_token",
  scopesSetting: "school_google_scopes",
  emailSetting: "school_google_email",
  authErrorSetting: "school_google_auth_error",
  includeGrantedScopes: false,
  notConnected: "School Google account not connected",
  accessToken: null,
  accessExpiry: 0,
  refreshing: null,
};

const SLOTS: Record<GoogleAccountId, GoogleAccountSlot> = { personal: PERSONAL, school: SCHOOL };

/** Failure of the OAuth token machinery; `code` lets callers translate it (messages are unchanged from before). */
export class GoogleAuthError extends Error {
  constructor(
    message: string,
    readonly code: "not_configured" | "not_connected" | "invalid_grant" | "token_error",
    /** Google's `error` string when it sent one (e.g. "invalid_grant", "access_denied"). */
    readonly googleError?: string,
  ) {
    super(message);
    this.name = "GoogleAuthError";
  }
}

/** Seconds until the token expires, with a 60s safety margin; Google omits/garbles expires_in rarely → assume 1h. */
function expiryFrom(expiresIn: unknown): number {
  const secs = typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600;
  return Date.now() + Math.max(secs - 60, 1) * 1000;
}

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

function clientConfigured(): boolean {
  return !!secretOr("google_client_id") && !!secretOr("google_client_secret");
}

function slotGrantedScopes(slot: GoogleAccountSlot): string[] {
  const v = getSetting<unknown>(slot.scopesSetting, null);
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
}

function slotAuthUrl(slot: GoogleAccountSlot, state: string): string {
  const clientId = secretOr("google_client_id");
  if (!clientId) throw new GoogleAuthError("Google client not configured", "not_configured");
  const p = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: slot.scopes.join(" "),
    access_type: "offline",
    prompt: "consent",
    ...(slot.includeGrantedScopes ? { include_granted_scopes: "true" } : {}),
    state,
  });
  return `${AUTH_ENDPOINT}?${p.toString()}`;
}

async function slotExchangeCode(slot: GoogleAccountSlot, code: string): Promise<void> {
  const clientId = secretOr("google_client_id");
  const clientSecret = secretOr("google_client_secret");
  if (!clientId || !clientSecret) throw new GoogleAuthError("Google client not configured", "not_configured");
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
  if (!r.ok) throw new GoogleAuthError(j.error_description || j.error || "token exchange failed", "token_error", typeof j.error === "string" ? j.error : undefined);
  if (j.refresh_token) setSecret(slot.refreshTokenSecret, j.refresh_token);
  setSetting(slot.authErrorSetting, null);
  if (typeof j.scope === "string") setSetting(slot.scopesSetting, j.scope.split(/\s+/).filter(Boolean));
  slot.accessToken = j.access_token;
  slot.accessExpiry = expiryFrom(j.expires_in);
  try {
    const me: any = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { authorization: `Bearer ${slot.accessToken}` },
    }).then((res) => res.json());
    if (me.email) setSetting(slot.emailSetting, me.email);
  } catch {
    /* email is best-effort */
  }
}

function slotDisconnect(slot: GoogleAccountSlot) {
  setSecret(slot.refreshTokenSecret, "");
  setSetting(slot.emailSetting, null);
  setSetting(slot.scopesSetting, null);
  setSetting(slot.authErrorSetting, null);
  slot.accessToken = null;
  slot.accessExpiry = 0;
  slot.refreshing = null;
}

async function slotAccessToken(slot: GoogleAccountSlot): Promise<string> {
  if (slot.accessToken && Date.now() < slot.accessExpiry) return slot.accessToken;
  if (slot.refreshing) return slot.refreshing;
  slot.refreshing = slotRefreshAccessToken(slot).finally(() => {
    slot.refreshing = null;
  });
  return slot.refreshing;
}

async function slotRefreshAccessToken(slot: GoogleAccountSlot): Promise<string> {
  const refreshToken = secretOr(slot.refreshTokenSecret);
  if (!refreshToken) throw new GoogleAuthError(slot.notConnected, "not_connected");
  const clientId = secretOr("google_client_id");
  const clientSecret = secretOr("google_client_secret");
  if (!clientId || !clientSecret) throw new GoogleAuthError("Google client not configured", "not_configured");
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
  if (!r.ok) {
    // invalid_grant is permanent: record it so the connector and the e-mail channel stop
    // reporting "ready" while every Gmail/Calendar call fails.
    const permanent = j?.error === "invalid_grant";
    if (permanent) setSetting(slot.authErrorSetting, String(j.error_description || "invalid_grant").slice(0, 200));
    throw new GoogleAuthError(j.error_description || "token refresh failed", permanent ? "invalid_grant" : "token_error", typeof j?.error === "string" ? j.error : undefined);
  }
  if (typeof j.access_token !== "string" || !j.access_token) throw new GoogleAuthError("token refresh returned no access_token", "token_error");
  if (getSetting<string | null>(slot.authErrorSetting, null)) setSetting(slot.authErrorSetting, null);
  slot.accessToken = j.access_token;
  slot.accessExpiry = expiryFrom(j.expires_in);
  if (typeof j.scope === "string") setSetting(slot.scopesSetting, j.scope.split(/\s+/).filter(Boolean));
  return slot.accessToken!;
}

// ---------------------------------------------------------------------------
// personal account (Gmail, Calendar, Drive, Sheets)
// ---------------------------------------------------------------------------

export function googleStatus(): GoogleStatus {
  const connected = !!secretOr(PERSONAL.refreshTokenSecret);
  const granted = slotGrantedScopes(PERSONAL);
  // Only judge re-consent when we actually recorded the grant (Mark I never did).
  const scopesShort = connected && granted.length > 0 ? SCOPES.some((s) => !granted.includes(s)) : connected && granted.length === 0 ? true : false;
  // Google rejected the stored refresh token (access revoked, or the weekly expiry of an
  // OAuth client left in "Testing"): nothing works until the user connects again.
  const authError = connected ? getSetting<string | null>(PERSONAL.authErrorSetting, null) : null;
  const needsReconsent = scopesShort || !!authError;
  return {
    configured: clientConfigured(),
    connected,
    email: getSetting<string | null>(PERSONAL.emailSetting, null),
    scopes: SCOPES,
    grantedScopes: granted,
    needsReconsent,
    ...(authError ? { authError } : {}),
  };
}

export function authUrl(state: string): string {
  return slotAuthUrl(PERSONAL, state);
}

export async function exchangeCode(code: string) {
  await slotExchangeCode(PERSONAL, code);
}

export function disconnectGoogle() {
  slotDisconnect(PERSONAL);
}

async function getAccessToken(): Promise<string> {
  return slotAccessToken(PERSONAL);
}

// ---------------------------------------------------------------------------
// school account (Google Classroom, read-only; used by src/school/classroom.ts)
// ---------------------------------------------------------------------------

export interface SchoolGoogleStatus {
  /** OAuth client id + secret are stored (shared with the personal connection). */
  configured: boolean;
  connected: boolean;
  email: string | null;
  scopes: string[];
  grantedScopes: string[];
  /** Requested scopes the owner did not grant (Google lets you untick them on the consent screen). */
  missingScopes: string[];
  /** Google's permanent refusal of the stored refresh token (null when healthy). */
  authError: string | null;
  /** True when this is the same Google account as the personal connection (probably the wrong one for Classroom). */
  sameAsPersonal: boolean;
}

export function schoolGoogleStatus(): SchoolGoogleStatus {
  const connected = !!secretOr(SCHOOL.refreshTokenSecret);
  const granted = slotGrantedScopes(SCHOOL);
  const email = getSetting<string | null>(SCHOOL.emailSetting, null);
  const personalEmail = secretOr(PERSONAL.refreshTokenSecret) ? getSetting<string | null>(PERSONAL.emailSetting, null) : null;
  return {
    configured: clientConfigured(),
    connected,
    email,
    scopes: [...SCHOOL_GOOGLE_SCOPES],
    grantedScopes: granted,
    missingScopes: connected && granted.length > 0 ? SCHOOL_GOOGLE_SCOPES.filter((s) => !granted.includes(s)) : [],
    authError: connected ? getSetting<string | null>(SCHOOL.authErrorSetting, null) : null,
    sameAsPersonal: !!email && !!personalEmail && email.toLowerCase() === personalEmail.toLowerCase(),
  };
}

/** Consent URL for the school account: read-only Classroom scopes, offline access, forced consent, no login hint. */
export function schoolGoogleAuthUrl(state: string): string {
  return slotAuthUrl(SCHOOL, state);
}

export async function exchangeSchoolGoogleCode(code: string): Promise<void> {
  await slotExchangeCode(SCHOOL, code);
  if (!secretOr(SCHOOL.refreshTokenSecret)) {
    throw new GoogleAuthError("Google did not return a refresh token for the school account. Remove JARVIS under myaccount.google.com → Security → Third-party access for that account, then connect again.", "token_error");
  }
}

export function disconnectSchoolGoogle() {
  slotDisconnect(SCHOOL);
}

/** Access token for the school account (refreshed on demand; never logged). Throws GoogleAuthError. */
export function schoolGoogleAccessToken(): Promise<string> {
  return slotAccessToken(SCHOOL);
}

/** Drop the cached school access token (after a 401) so the next call refreshes it. */
export function invalidateSchoolGoogleAccessToken() {
  SCHOOL.accessToken = null;
  SCHOOL.accessExpiry = 0;
}

/** Test hook: forget every cached access token. */
export function resetGoogleTokenCachesForTests() {
  for (const slot of Object.values(SLOTS)) {
    slot.accessToken = null;
    slot.accessExpiry = 0;
    slot.refreshing = null;
  }
}

function base64url(s: string): string {
  return Buffer.from(s).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(s: string): string {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(b64, "base64").toString("utf8");
}

// ---------------------------------------------------------------------------
// generic authenticated request
// ---------------------------------------------------------------------------

interface GapiOptions {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** Arrays are appended as repeated params (e.g. metadataHeaders). */
  query?: Record<string, string | number | boolean | undefined | string[]>;
  body?: unknown;
  /** Return the raw text instead of parsed JSON. */
  text?: boolean;
  what?: string;
}

/** Translate a Google error payload into a readable message (scope problems become actionable). */
function describeGoogleError(status: number, j: any, what: string): string {
  const msg: string = j?.error?.message || j?.error_description || (typeof j?.error === "string" ? j.error : "") || `${what} failed (HTTP ${status})`;
  if (status === 403 && /insufficient|scope|permission/i.test(msg)) {
    return `${msg}. The Google connection was granted fewer scopes than this action needs — reconnect Google in Settings → Google to grant the new permissions.`;
  }
  if (status === 401) return `${msg}. Google rejected the access token — reconnect Google in Settings → Google.`;
  return msg;
}

async function gapi<T = any>(url: string, opts: GapiOptions = {}): Promise<T> {
  const token = await getAccessToken();
  const u = new URL(url);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v === undefined || v === "") continue;
    if (Array.isArray(v)) for (const item of v) u.searchParams.append(k, item);
    else u.searchParams.set(k, String(v));
  }
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(u.toString(), {
    method: opts.method ?? "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const what = opts.what ?? `${opts.method ?? "GET"} ${u.pathname}`;
  if (opts.text) {
    const text = await r.text();
    if (!r.ok) {
      let j: any = null;
      try {
        j = JSON.parse(text);
      } catch {
        /* not json */
      }
      throw new Error(describeGoogleError(r.status, j, what));
    }
    return text as unknown as T;
  }
  const raw = await r.text();
  let j: any = null;
  if (raw) {
    try {
      j = JSON.parse(raw);
    } catch {
      if (r.ok) return raw as unknown as T;
    }
  }
  if (!r.ok) throw new Error(describeGoogleError(r.status, j, what));
  return (j ?? {}) as T;
}

// ---------------------------------------------------------------------------
// Gmail
// ---------------------------------------------------------------------------

function rfc822(to: string, subject: string, body: string): string {
  // Header values must be single-line; strip CR/LF so a caller cannot inject headers.
  const clean = (s: string) => s.replace(/[\r\n]+/g, " ").trim();
  return base64url(
    [`To: ${clean(to)}`, `Subject: ${clean(subject)}`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "", body].join("\r\n"),
  );
}

/** Create a Gmail DRAFT (never auto-sends). Returns the draft id. */
export async function gmailCreateDraft(to: string, subject: string, body: string): Promise<string> {
  const j = await gapi<any>(`${GMAIL}/drafts`, { method: "POST", body: { message: { raw: rfc822(to, subject, body) } }, what: "gmail draft" });
  return j.id;
}

/** SEND an email from the connected account. Returns the message id. */
export async function gmailSend(to: string, subject: string, body: string): Promise<string> {
  if (!to.trim()) throw new Error("recipient required");
  const j = await gapi<any>(`${GMAIL}/messages/send`, { method: "POST", body: { raw: rfc822(to, subject, body) }, what: "gmail send" });
  return j.id;
}

export interface GmailSummary {
  id: string;
  threadId?: string;
  from: string;
  to?: string;
  subject: string;
  date: string;
  snippet: string;
  labels?: string[];
}

function headerMap(headers: { name?: string; value?: string }[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of headers ?? []) if (h.name) out[h.name.toLowerCase()] = h.value ?? "";
  return out;
}

/** Search with Gmail query syntax (e.g. `from:bob is:unread newer_than:2d`). */
export async function gmailSearch(q: string, max = 10): Promise<GmailSummary[]> {
  const maxResults = Math.max(1, Math.min(50, Math.floor(max) || 10));
  const list = await gapi<any>(`${GMAIL}/messages`, { query: { q, maxResults }, what: "gmail search" });
  const ids: string[] = (list.messages ?? []).map((m: any) => String(m.id));
  if (!ids.length) return [];
  // Metadata fetches in small parallel batches (be polite to the quota).
  const out: GmailSummary[] = [];
  const BATCH = 5;
  for (let i = 0; i < ids.length; i += BATCH) {
    const chunk = ids.slice(i, i + BATCH);
    const rows = await Promise.all(
      chunk.map((id) =>
        gapi<any>(`${GMAIL}/messages/${encodeURIComponent(id)}`, {
          query: { format: "metadata", metadataHeaders: ["From", "To", "Subject", "Date"] },
          what: "gmail metadata",
        }).catch(() => null),
      ),
    );
    for (const m of rows) {
      if (!m) continue;
      const h = headerMap(m.payload?.headers);
      out.push({
        id: String(m.id),
        threadId: m.threadId ? String(m.threadId) : undefined,
        from: h.from ?? "",
        to: h.to,
        subject: h.subject ?? "(no subject)",
        date: h.date ?? (m.internalDate ? new Date(Number(m.internalDate)).toISOString() : ""),
        snippet: String(m.snippet ?? ""),
        labels: Array.isArray(m.labelIds) ? m.labelIds : undefined,
      });
    }
  }
  return out;
}

export interface GmailMessage {
  id: string;
  threadId?: string;
  headers: Record<string, string>;
  text: string;
  snippet?: string;
  labels?: string[];
  /** True when the body came from an HTML part (tags stripped). */
  fromHtml?: boolean;
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

/** Walk the MIME tree collecting the first text/plain (preferred) or text/html body. */
function extractBody(payload: any): { text: string; fromHtml: boolean } {
  let plain = "";
  let html = "";
  const visit = (part: any, depth = 0) => {
    if (!part || depth > 20) return;
    const mime: string = part.mimeType ?? "";
    const data: string | undefined = part.body?.data;
    if (data && mime.startsWith("text/plain") && !plain) plain = fromBase64url(data);
    else if (data && mime.startsWith("text/html") && !html) html = fromBase64url(data);
    for (const p of part.parts ?? []) visit(p, depth + 1);
  };
  visit(payload);
  if (plain.trim()) return { text: plain, fromHtml: false };
  if (html.trim()) return { text: stripHtml(html), fromHtml: true };
  return { text: "", fromHtml: false };
}

/** Read one message: headers (lower-cased names) + plain text body. */
export async function gmailRead(id: string): Promise<GmailMessage> {
  const m = await gapi<any>(`${GMAIL}/messages/${encodeURIComponent(id)}`, { query: { format: "full" }, what: "gmail read" });
  const headers = headerMap(m.payload?.headers);
  const body = extractBody(m.payload);
  const text = body.text.length > GOOGLE_TEXT_CAP ? `${body.text.slice(0, GOOGLE_TEXT_CAP)}\n…(truncated, ${body.text.length} chars)` : body.text;
  return {
    id: String(m.id),
    threadId: m.threadId ? String(m.threadId) : undefined,
    headers,
    text,
    snippet: m.snippet ? String(m.snippet) : undefined,
    labels: Array.isArray(m.labelIds) ? m.labelIds : undefined,
    fromHtml: body.fromHtml,
  };
}

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------

function toCalendarEvent(e: any): CalendarEvent {
  return {
    id: e.id,
    summary: e.summary || "(no title)",
    start: e.start?.dateTime || e.start?.date || null,
    end: e.end?.dateTime || e.end?.date || null,
    location: e.location || null,
  };
}

export async function calendarListEvents(maxResults = 10, opts: { timeMin?: string; timeMax?: string } = {}): Promise<CalendarEvent[]> {
  const j = await gapi<any>(`${CALENDAR}/calendars/primary/events`, {
    query: {
      timeMin: opts.timeMin ?? new Date().toISOString(),
      timeMax: opts.timeMax,
      maxResults: String(Math.max(1, Math.min(250, maxResults))),
      singleEvents: "true",
      orderBy: "startTime",
    },
    what: "calendar list",
  });
  return (j.items || []).map(toCalendarEvent);
}

/** `2026-10-01` → all-day; anything else is treated as an RFC3339 date-time. */
function eventTime(v: string): { date: string } | { dateTime: string } {
  const s = v.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { date: s };
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new Error(`invalid date/time "${v}" (use ISO 8601, e.g. 2026-10-01T14:00:00-04:00, or YYYY-MM-DD for all-day)`);
  return { dateTime: d.toISOString() };
}

export interface CalendarEventInput {
  summary: string;
  start: string;
  end: string;
  description?: string;
  location?: string;
  attendees?: string[];
}

export async function calendarCreateEvent(input: CalendarEventInput): Promise<CalendarEvent> {
  if (!input.summary?.trim()) throw new Error("summary required");
  const body: Record<string, unknown> = {
    summary: input.summary.trim(),
    start: eventTime(input.start),
    end: eventTime(input.end),
  };
  if (input.description) body.description = input.description;
  if (input.location) body.location = input.location;
  if (input.attendees?.length) body.attendees = input.attendees.map((email) => ({ email }));
  const j = await gapi<any>(`${CALENDAR}/calendars/primary/events`, { method: "POST", body, what: "calendar create" });
  return toCalendarEvent(j);
}

export async function calendarUpdateEvent(id: string, patch: Partial<CalendarEventInput>): Promise<CalendarEvent> {
  const body: Record<string, unknown> = {};
  if (patch.summary !== undefined) body.summary = patch.summary;
  if (patch.start !== undefined) body.start = eventTime(patch.start);
  if (patch.end !== undefined) body.end = eventTime(patch.end);
  if (patch.description !== undefined) body.description = patch.description;
  if (patch.location !== undefined) body.location = patch.location;
  if (patch.attendees !== undefined) body.attendees = patch.attendees.map((email) => ({ email }));
  if (!Object.keys(body).length) throw new Error("nothing to update");
  const j = await gapi<any>(`${CALENDAR}/calendars/primary/events/${encodeURIComponent(id)}`, { method: "PATCH", body, what: "calendar update" });
  return toCalendarEvent(j);
}

// ---------------------------------------------------------------------------
// Drive
// ---------------------------------------------------------------------------

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  size?: number | null;
  webViewLink?: string;
}

const DRIVE_QUERY_SYNTAX = /\b(contains|=|!=|<|>|in\b|and\b|or\b|not\b|mimeType|name\s*=|fullText|trashed|parents|modifiedTime)/i;

/** Accepts either free text (full-text search) or a raw Drive `q` expression. */
export function driveQuery(q: string): string {
  const s = q.trim();
  if (!s) return "trashed = false";
  if (DRIVE_QUERY_SYNTAX.test(s) && /['=<>]/.test(s)) return s.includes("trashed") ? s : `(${s}) and trashed = false`;
  const esc = s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  return `(fullText contains '${esc}' or name contains '${esc}') and trashed = false`;
}

export async function driveSearch(q: string, max = 10): Promise<DriveFile[]> {
  const j = await gapi<any>(`${DRIVE}/files`, {
    query: {
      q: driveQuery(q),
      pageSize: Math.max(1, Math.min(100, Math.floor(max) || 10)),
      fields: "files(id,name,mimeType,modifiedTime,size,webViewLink)",
      orderBy: "modifiedTime desc",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
    },
    what: "drive search",
  });
  return (j.files ?? []).map((f: any) => ({
    id: String(f.id),
    name: String(f.name ?? ""),
    mimeType: String(f.mimeType ?? ""),
    modifiedTime: f.modifiedTime,
    size: f.size !== undefined ? Number(f.size) : null,
    webViewLink: f.webViewLink,
  }));
}

const EXPORT_MIME: Record<string, string> = {
  "application/vnd.google-apps.document": "text/plain",
  "application/vnd.google-apps.presentation": "text/plain",
  "application/vnd.google-apps.spreadsheet": "text/csv",
  "application/vnd.google-apps.script": "application/vnd.google-apps.script+json",
};

const TEXT_LIKE = /^(text\/|application\/(json|xml|javascript|x-yaml|yaml|toml|csv|x-sh|sql|rtf))/i;

export interface DriveTextFile extends DriveFile {
  text: string;
  truncated: boolean;
  exportedAs?: string;
}

/** Google Docs/Slides export as text/plain, Sheets as CSV; plain text-like files are downloaded. */
export async function driveReadText(fileId: string): Promise<DriveTextFile> {
  const meta = await gapi<any>(`${DRIVE}/files/${encodeURIComponent(fileId)}`, {
    query: { fields: "id,name,mimeType,modifiedTime,size,webViewLink", supportsAllDrives: "true" },
    what: "drive metadata",
  });
  const file: DriveFile = {
    id: String(meta.id),
    name: String(meta.name ?? ""),
    mimeType: String(meta.mimeType ?? ""),
    modifiedTime: meta.modifiedTime,
    size: meta.size !== undefined ? Number(meta.size) : null,
    webViewLink: meta.webViewLink,
  };
  let text: string;
  let exportedAs: string | undefined;
  if (EXPORT_MIME[file.mimeType]) {
    exportedAs = EXPORT_MIME[file.mimeType]!;
    text = await gapi<string>(`${DRIVE}/files/${encodeURIComponent(fileId)}/export`, { query: { mimeType: exportedAs }, text: true, what: "drive export" });
  } else if (TEXT_LIKE.test(file.mimeType) || /\.(md|txt|csv|json|ya?ml|log|ts|js|py|html?)$/i.test(file.name)) {
    if (file.size && file.size > 5_000_000) throw new Error(`"${file.name}" is ${Math.round(file.size / 1_000_000)} MB — too large to read as text`);
    text = await gapi<string>(`${DRIVE}/files/${encodeURIComponent(fileId)}`, { query: { alt: "media", supportsAllDrives: "true" }, text: true, what: "drive download" });
  } else {
    throw new Error(`"${file.name}" is ${file.mimeType || "an unknown type"} — not a text document (open it at ${file.webViewLink ?? "drive.google.com"})`);
  }
  const truncated = text.length > GOOGLE_TEXT_CAP;
  return { ...file, text: truncated ? text.slice(0, GOOGLE_TEXT_CAP) : text, truncated, exportedAs };
}

// ---------------------------------------------------------------------------
// Sheets
// ---------------------------------------------------------------------------

export type SheetCell = string | number | boolean | null;

/** Accepts a spreadsheet id OR a full docs.google.com URL. */
export function spreadsheetIdFrom(input: string): string {
  const s = input.trim();
  const m = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(s);
  return m ? m[1]! : s;
}

export async function sheetsReadRange(spreadsheetId: string, range: string): Promise<{ range: string; values: SheetCell[][] }> {
  const id = spreadsheetIdFrom(spreadsheetId);
  const j = await gapi<any>(`${SHEETS}/${encodeURIComponent(id)}/values/${encodeURIComponent(range)}`, {
    query: { valueRenderOption: "UNFORMATTED_VALUE", dateTimeRenderOption: "FORMATTED_STRING" },
    what: "sheets read",
  });
  return { range: String(j.range ?? range), values: Array.isArray(j.values) ? j.values : [] };
}

export async function sheetsAppend(
  spreadsheetId: string,
  range: string,
  values: SheetCell[][],
): Promise<{ updatedRange: string; updatedRows: number; updatedCells: number }> {
  if (!Array.isArray(values) || !values.length) throw new Error("values must be a non-empty array of rows");
  const id = spreadsheetIdFrom(spreadsheetId);
  const j = await gapi<any>(`${SHEETS}/${encodeURIComponent(id)}/values/${encodeURIComponent(range)}:append`, {
    method: "POST",
    query: { valueInputOption: "USER_ENTERED", insertDataOption: "INSERT_ROWS" },
    body: { range, majorDimension: "ROWS", values },
    what: "sheets append",
  });
  const u = j.updates ?? {};
  return { updatedRange: String(u.updatedRange ?? range), updatedRows: Number(u.updatedRows ?? values.length), updatedCells: Number(u.updatedCells ?? 0) };
}
