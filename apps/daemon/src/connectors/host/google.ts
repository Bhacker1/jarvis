// Host connector: Google Workspace over the daemon's own OAuth client
// (apps/daemon/src/integrations/google.ts). Gmail search/read/draft/send,
// Calendar list/create/update, Drive search/read, Sheets read/append, plus two
// Pulse sources (upcoming calendar events, new important mail).
import { z } from "zod/v4";
import type { Connector, ConnectorContext, ConnectorStatus, EventSource, Tool } from "@jarvis/core";
import * as google from "../../integrations/google";
import { capText, defineTool, fmtWhen, jsonResult, needsSetup, ready, textResult, userTz } from "./_util";

const SETTINGS_HINT = "Settings → Google";
export const GOOGLE_HELP = {
  client: `Create an OAuth client (Desktop app) in Google Cloud Console → APIs & Services → Credentials, enable the Gmail, Calendar, Drive and Sheets APIs, then paste the client ID and secret in ${SETTINGS_HINT} and press Connect.`,
  connect: `Open ${SETTINGS_HINT} and press Connect to sign in with the Google account JARVIS should use.`,
  reconsent: `Google was connected with the older (Mark I) scopes. Open ${SETTINGS_HINT} and press Connect again to grant Gmail read/send, Calendar write, Drive and Sheets access.`,
};

const requirements: Connector["requirements"] = [
  { key: "google_client_id", label: "Google OAuth client ID", kind: "secret", help: GOOGLE_HELP.client, placeholder: "xxxx.apps.googleusercontent.com" },
  { key: "google_client_secret", label: "Google OAuth client secret", kind: "secret", help: GOOGLE_HELP.client },
  { key: "google_refresh_token", label: "Google account", kind: "oauth", help: GOOGLE_HELP.connect },
];

export function googleConnectorStatus(): ConnectorStatus {
  const s = google.googleStatus();
  if (!s.configured) return needsSetup(`Google OAuth client not configured. ${GOOGLE_HELP.client}`, ["google_client_id", "google_client_secret"]);
  if (!s.connected) return needsSetup(`Google account not connected. ${GOOGLE_HELP.connect}`, ["google_refresh_token"]);
  if (s.authError) return needsSetup(`Google access expired or was revoked (${s.authError}). Open ${SETTINGS_HINT} and press Connect again.`, ["google_refresh_token"]);
  return ready(`${s.email ?? "Connected"}${s.needsReconsent ? " — reconnect to grant the new Gmail/Calendar/Drive/Sheets scopes" : ""}`);
}

function requireConnected() {
  const s = google.googleStatus();
  if (!s.configured) throw new Error(`Google is not set up. ${GOOGLE_HELP.client}`);
  if (!s.connected) throw new Error(`Google is not connected. ${GOOGLE_HELP.connect}`);
}

const CellSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export function googleTools(): Tool[] {
  return [
    // ---- Gmail ----------------------------------------------------------
    defineTool({
      name: "gmail_search",
      description: "Search the user's Gmail with Gmail query syntax (from:, to:, subject:, is:unread, newer_than:2d, has:attachment, label:). Returns id, from, subject, date and snippet per message.",
      inputSchema: z.object({
        q: z.string().min(1).max(500).describe("Gmail search query."),
        max: z.number().int().min(1).max(50).default(10),
      }),
      risk: "read",
      async run(ctx, input) {
        requireConnected();
        const rows = await google.gmailSearch(input.q, input.max);
        if (!rows.length) return textResult(`No messages match "${input.q}".`, "no messages");
        const text = rows.map((m) => `• [${m.id}] ${m.date} — ${m.from}\n  ${m.subject}\n  ${m.snippet}`).join("\n");
        ctx.log("debug", "gmail_search", { count: rows.length });
        return { content: [{ type: "text", text: capText(text) }, { type: "json", value: rows }], summary: `${rows.length} message${rows.length === 1 ? "" : "s"}` };
      },
    }),
    defineTool({
      name: "gmail_read",
      description: "Read one Gmail message by id (from gmail_search): headers plus the plain-text body.",
      inputSchema: z.object({ id: z.string().min(1) }),
      risk: "read",
      async run(_ctx, input) {
        requireConnected();
        const m = await google.gmailRead(input.id);
        const h = m.headers;
        const text = [`From: ${h.from ?? ""}`, `To: ${h.to ?? ""}`, `Date: ${h.date ?? ""}`, `Subject: ${h.subject ?? ""}`, "", m.text || "(empty body)"].join("\n");
        return { content: [{ type: "text", text: capText(text) }, { type: "json", value: { id: m.id, threadId: m.threadId, headers: h, labels: m.labels, fromHtml: m.fromHtml } }], summary: h.subject || `message ${m.id}` };
      },
    }),
    defineTool({
      name: "gmail_draft",
      description: "Create a Gmail DRAFT (nothing is sent). Use this by default for email the user has not asked you to send.",
      inputSchema: z.object({
        to: z.string().min(3).max(500).describe("Recipient address(es), comma-separated."),
        subject: z.string().max(300),
        body: z.string().min(1).max(50_000).describe("Plain-text body."),
      }),
      risk: "write",
      async run(_ctx, input) {
        requireConnected();
        const id = await google.gmailCreateDraft(input.to, input.subject, input.body);
        return jsonResult({ draftId: id, to: input.to, subject: input.subject }, `Draft to ${input.to}: "${input.subject}"`);
      },
    }),
    defineTool({
      name: "gmail_send",
      description: "SEND an email from the user's Gmail account. Leaves the machine — only when the user explicitly asked to send.",
      inputSchema: z.object({
        to: z.string().min(3).max(500).describe("Recipient address(es), comma-separated."),
        subject: z.string().max(300),
        body: z.string().min(1).max(50_000).describe("Plain-text body."),
      }),
      risk: "send",
      async run(_ctx, input) {
        requireConnected();
        const id = await google.gmailSend(input.to, input.subject, input.body);
        return jsonResult({ messageId: id, to: input.to, subject: input.subject }, `Sent to ${input.to}: "${input.subject}"`);
      },
    }),
    // ---- Calendar -------------------------------------------------------
    defineTool({
      name: "gcal_list",
      description: "List upcoming events on the user's primary Google Calendar (optionally within a time window).",
      inputSchema: z.object({
        max: z.number().int().min(1).max(100).default(10),
        timeMin: z.string().optional().describe("ISO date-time; default now."),
        timeMax: z.string().optional().describe("ISO date-time; default open-ended."),
      }),
      risk: "read",
      async run(ctx, input) {
        requireConnected();
        const events = await google.calendarListEvents(input.max, { timeMin: input.timeMin, timeMax: input.timeMax });
        if (!events.length) return textResult("No upcoming events.", "no events");
        const tz = userTz(ctx);
        const text = events.map((e) => `• ${e.start && /T/.test(e.start) ? fmtWhen(new Date(e.start).getTime(), tz) : e.start ?? ""} — ${e.summary}${e.location ? ` @ ${e.location}` : ""} (id ${e.id})`).join("\n");
        return { content: [{ type: "text", text }, { type: "json", value: events }], summary: `${events.length} event${events.length === 1 ? "" : "s"}` };
      },
    }),
    defineTool({
      name: "gcal_create",
      description: "Create an event on the user's primary Google Calendar. Times are ISO 8601 with offset (or YYYY-MM-DD for all-day).",
      inputSchema: z.object({
        summary: z.string().min(1).max(300),
        start: z.string().min(4).describe("e.g. 2026-10-03T14:00:00-04:00 or 2026-10-03"),
        end: z.string().min(4),
        description: z.string().max(5000).optional(),
        location: z.string().max(500).optional(),
        attendees: z.array(z.string().email()).max(50).optional().describe("Invites are sent by Google when attendees are given."),
      }),
      risk: "write",
      async run(_ctx, input) {
        requireConnected();
        const ev = await google.calendarCreateEvent(input);
        return jsonResult(ev, `Created "${ev.summary}" ${ev.start ?? ""}`);
      },
    }),
    defineTool({
      name: "gcal_update",
      description: "Update an existing Google Calendar event (by id from gcal_list): title, times, description, location, attendees.",
      inputSchema: z.object({
        id: z.string().min(1),
        summary: z.string().min(1).max(300).optional(),
        start: z.string().min(4).optional(),
        end: z.string().min(4).optional(),
        description: z.string().max(5000).optional(),
        location: z.string().max(500).optional(),
        attendees: z.array(z.string().email()).max(50).optional(),
      }),
      risk: "write",
      async run(_ctx, input) {
        requireConnected();
        const { id, ...patch } = input;
        const ev = await google.calendarUpdateEvent(id, patch);
        return jsonResult(ev, `Updated "${ev.summary}"`);
      },
    }),
    // ---- Drive ----------------------------------------------------------
    defineTool({
      name: "gdrive_search",
      description: "Search the user's Google Drive by text (name or content) or a raw Drive query (e.g. \"mimeType = 'application/vnd.google-apps.spreadsheet'\"). Returns id, name, type, modified time, link.",
      inputSchema: z.object({
        q: z.string().min(1).max(500),
        max: z.number().int().min(1).max(50).default(10),
      }),
      risk: "read",
      async run(_ctx, input) {
        requireConnected();
        const files = await google.driveSearch(input.q, input.max);
        if (!files.length) return textResult(`No Drive files match "${input.q}".`, "no files");
        const text = files.map((f) => `• ${f.name} (${f.mimeType.replace("application/vnd.google-apps.", "google ")}) — id ${f.id}${f.modifiedTime ? `, modified ${f.modifiedTime.slice(0, 10)}` : ""}`).join("\n");
        return { content: [{ type: "text", text }, { type: "json", value: files }], summary: `${files.length} file${files.length === 1 ? "" : "s"}` };
      },
    }),
    defineTool({
      name: "gdrive_read",
      description: "Read a Drive file as text: Google Docs/Slides export as plain text, Sheets as CSV, text-like files are downloaded. Binary files are refused.",
      inputSchema: z.object({ fileId: z.string().min(1).describe("File id from gdrive_search (or a Drive URL's /d/<id> part).") }),
      risk: "read",
      async run(_ctx, input) {
        requireConnected();
        const m = /\/d\/([A-Za-z0-9_-]+)/.exec(input.fileId);
        const f = await google.driveReadText(m ? m[1]! : input.fileId);
        const head = `${f.name} (${f.exportedAs ?? f.mimeType})${f.truncated ? " — truncated" : ""}\n\n`;
        return { content: [{ type: "text", text: capText(head + f.text, 60_000) }], summary: `Read "${f.name}" (${f.text.length} chars)` };
      },
    }),
    // ---- Sheets ---------------------------------------------------------
    defineTool({
      name: "gsheets_read",
      description: "Read a range from a Google Sheet (A1 notation, e.g. 'Sheet1!A1:D20'). Accepts a spreadsheet id or URL.",
      inputSchema: z.object({
        spreadsheetId: z.string().min(1),
        range: z.string().min(1).max(200),
      }),
      risk: "read",
      async run(_ctx, input) {
        requireConnected();
        const r = await google.sheetsReadRange(input.spreadsheetId, input.range);
        if (!r.values.length) return textResult(`Range ${r.range} is empty.`, "empty range");
        const text = r.values.slice(0, 200).map((row) => row.map((c) => (c == null ? "" : String(c))).join("\t")).join("\n");
        return { content: [{ type: "text", text: capText(text) }, { type: "json", value: r }], summary: `${r.values.length} row${r.values.length === 1 ? "" : "s"} from ${r.range}` };
      },
    }),
    defineTool({
      name: "gsheets_append",
      description: "Append rows to a Google Sheet below the table that starts at `range` (e.g. 'Sheet1!A1'). values is an array of rows (arrays of cells).",
      inputSchema: z.object({
        spreadsheetId: z.string().min(1),
        range: z.string().min(1).max(200),
        values: z.array(z.array(CellSchema).min(1)).min(1).max(500),
      }),
      risk: "write",
      async run(_ctx, input) {
        requireConnected();
        const r = await google.sheetsAppend(input.spreadsheetId, input.range, input.values);
        return jsonResult(r, `Appended ${r.updatedRows} row${r.updatedRows === 1 ? "" : "s"} to ${r.updatedRange}`);
      },
    }),
  ];
}

// ---------------------------------------------------------------------------
// Pulse sources (spec §7): upcoming calendar events, new important mail
// ---------------------------------------------------------------------------

const CAL_POLL_MS = 5 * 60_000;
const GMAIL_POLL_MS = 5 * 60_000;
const UPCOMING_WINDOW_MS = 30 * 60_000;

export function googleEventSources(ctx: ConnectorContext): EventSource[] {
  return [
    {
      id: "gcal:upcoming",
      description: "Calendar events starting within the next 30 minutes (polled every 5 min).",
      start(emit) {
        const tick = async () => {
          if (!google.googleStatus().connected) return;
          try {
            const now = Date.now();
            const events = await google.calendarListEvents(10, { timeMin: new Date(now).toISOString(), timeMax: new Date(now + UPCOMING_WINDOW_MS).toISOString() });
            for (const e of events) {
              if (!e.start || !/T/.test(e.start)) continue; // skip all-day events
              const startsIn = Math.round((new Date(e.start).getTime() - now) / 60_000);
              if (startsIn < 0 || startsIn > 30) continue;
              emit({
                type: "calendar.upcoming",
                title: `${e.summary} starts in ${startsIn} min`,
                source: "google",
                urgency: startsIn <= 10 ? "high" : "normal",
                fingerprint: `calendar.upcoming:${e.id}`,
                data: { id: e.id, summary: e.summary, start: e.start, end: e.end, location: e.location, startsInMin: startsIn },
              });
            }
          } catch (e) {
            ctx.log("debug", "gcal:upcoming poll failed", { error: (e as Error).message });
          }
        };
        const stop = ctx.setInterval(() => void tick(), CAL_POLL_MS);
        void tick();
        return stop;
      },
    },
    {
      id: "gmail:important",
      description: "New unread mail Gmail marks important (polled every 5 min).",
      start(emit) {
        const tick = async () => {
          if (!google.googleStatus().connected) return;
          try {
            const rows = await google.gmailSearch("is:unread is:important newer_than:1d -category:promotions", 10);
            for (const m of rows) {
              emit({
                type: "gmail.new",
                title: `Mail from ${m.from.replace(/<.*>/, "").trim() || m.from}: ${m.subject}`,
                source: "google",
                urgency: "normal",
                fingerprint: `gmail.new:${m.id}`,
                data: { id: m.id, threadId: m.threadId, from: m.from, subject: m.subject, date: m.date, snippet: m.snippet },
              });
            }
          } catch (e) {
            ctx.log("debug", "gmail:important poll failed", { error: (e as Error).message });
          }
        };
        const stop = ctx.setInterval(() => void tick(), GMAIL_POLL_MS);
        void tick();
        return stop;
      },
    },
  ];
}

export const googleConnector: Connector = {
  id: "google",
  name: "Google",
  category: "google",
  icon: "mail",
  description: "Gmail (search, read, draft, send), Google Calendar (list, create, update), Drive (search, read) and Sheets (read, append) through the user's own Google account.",
  requirements,
  guidance:
    "Google tools act on the user's real account. Draft email (gmail_draft) unless the user clearly asked you to send; gmail_send needs approval. Quote dates/times in the user's timezone. For Drive documents, read with gdrive_read before summarising. Sheets ranges use A1 notation and need the sheet name when the spreadsheet has several tabs.",
  status: () => googleConnectorStatus(),
  tools: () => googleTools(),
  eventSources: (ctx) => googleEventSources(ctx),
  async selfTest() {
    const t0 = Date.now();
    const st = googleConnectorStatus();
    if (st.state !== "ready") return { ok: false, detail: st.detail ?? "not ready", durationMs: Date.now() - t0 };
    try {
      const events = await google.calendarListEvents(1);
      const s = google.googleStatus();
      return { ok: true, detail: `${s.email ?? "connected"}; calendar reachable (${events.length ? "next: " + events[0]!.summary : "no upcoming events"})${s.needsReconsent ? "; reconnect for new scopes" : ""}`, durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
};
