// calendly connector — Calendly API v2 with a personal access token (secret `calendly.token`).
import { z } from "zod/v4";
import type { Connector, ConnectorRequirement, ToolContext } from "@jarvis/core";
import { apiRequest, bearer, credentialStatus, defineTool, fmtWhen, requireSecret, textResult, timedTest, userTz } from "../_util/comms-common";

const API = "https://api.calendly.com";
const TOKEN_HINT = "Calendly → Integrations & apps → API & webhooks → Personal access tokens → generate, paste into `calendly.token`.";
const requirements: ConnectorRequirement[] = [{ key: "calendly.token", label: "Calendly personal access token", kind: "secret", help: TOKEN_HINT }];

type Rec = Record<string, unknown>;
type Ctx = Pick<ToolContext, "getSecret" | "getSetting" | "signal">;

async function calendly<T = Rec>(ctx: Ctx, path: string, query: Record<string, string | number | undefined> = {}): Promise<T> {
  const token = requireSecret(ctx, "calendly.token", TOKEN_HINT);
  const r = await apiRequest<T>(API + path, { headers: bearer(token), query, service: "Calendly", signal: ctx.signal });
  return r.json as T;
}

async function me(ctx: Ctx): Promise<Rec> {
  const r = await calendly<{ resource: Rec }>(ctx, "/users/me");
  return r.resource;
}

export interface CalendlyEvent {
  name: string;
  start: string;
  end: string;
  status: string;
  location: string;
  invitees: number;
  uri: string;
}

export function shapeEvent(e0: unknown): CalendlyEvent {
  const e = (e0 ?? {}) as Rec;
  const loc = (e.location ?? {}) as Rec;
  const location = String(loc.join_url ?? loc.location ?? loc.type ?? "");
  return {
    name: String(e.name ?? ""),
    start: String(e.start_time ?? ""),
    end: String(e.end_time ?? ""),
    status: String(e.status ?? ""),
    location,
    invitees: Number((e.invitees_counter as Rec | undefined)?.active ?? 0),
    uri: String(e.uri ?? ""),
  };
}

export const calendlyConnector: Connector = {
  id: "calendly",
  name: "Calendly",
  category: "business",
  description: "See your Calendly profile, event types and scheduled meetings (with invitee names when asked).",
  icon: "calendar-check",
  requirements,
  guidance: "Scheduled events come from Calendly's own records (bookings), distinct from Google Calendar. Use calendly_scheduled_events for 'who booked time with me' questions.",
  status: (ctx) => credentialStatus(ctx, requirements, "Token present."),
  tools: () => [
    defineTool({
      name: "calendly_me",
      description: "The Calendly user profile (name, email, scheduling URL, timezone) and the event types you offer.",
      inputSchema: z.object({}),
      risk: "read",
      async run(ctx) {
        const u = await me(ctx);
        const types = await calendly<{ collection: Rec[] }>(ctx, "/event_types", { user: String(u.uri), active: "true", count: 50 }).catch(() => ({ collection: [] as Rec[] }));
        const lines = [`${String(u.name)} <${String(u.email)}> — ${String(u.scheduling_url)} (tz ${String(u.timezone)})`, `Event types: ${types.collection.map((t) => `${String(t.name)} (${String(t.duration)} min, ${String(t.scheduling_url)})`).join("; ") || "none active"}`];
        return textResult(lines.join("\n"), `Calendly: ${String(u.name)}`);
      },
    }),
    defineTool({
      name: "calendly_scheduled_events",
      description: "Scheduled Calendly meetings in a window (default: next 14 days), with time, event name, location/join link and, optionally, invitee names/emails.",
      inputSchema: z.object({
        daysAhead: z.number().int().min(0).max(365).default(14),
        daysBack: z.number().int().min(0).max(365).default(0).describe("Also include meetings from the last N days."),
        status: z.enum(["active", "canceled"]).default("active"),
        includeInvitees: z.boolean().default(true).describe("Fetch invitee names/emails (one extra request per event, max 20)."),
        limit: z.number().int().min(1).max(100).default(25),
      }),
      risk: "read",
      async run(ctx, input) {
        const u = await me(ctx);
        const now = Date.now();
        const r = await calendly<{ collection: Rec[] }>(ctx, "/scheduled_events", {
          user: String(u.uri),
          status: input.status,
          min_start_time: new Date(now - input.daysBack * 86_400_000).toISOString(),
          max_start_time: new Date(now + Math.max(input.daysAhead, 0) * 86_400_000 + 1).toISOString(),
          sort: "start_time:asc",
          count: input.limit,
        });
        const tz = userTz(ctx);
        const events = r.collection.map(shapeEvent);
        const lines: string[] = [];
        let fetched = 0;
        for (const e of events) {
          let who = "";
          if (input.includeInvitees && fetched < 20) {
            fetched++;
            try {
              const inv = await calendly<{ collection: Rec[] }>(ctx, `${e.uri.replace(API, "")}/invitees`, { count: 10 });
              who = inv.collection.map((i) => `${String(i.name)} <${String(i.email)}>`).join(", ");
            } catch {
              who = "";
            }
          }
          lines.push(`• ${fmtWhen(e.start, tz)}–${fmtWhen(e.end, tz).split(", ").pop()} · ${e.name}${who ? ` with ${who}` : ` (${e.invitees} invitee${e.invitees === 1 ? "" : "s"})`}${e.location ? ` · ${e.location}` : ""}${e.status !== "active" ? ` [${e.status}]` : ""}`);
        }
        return textResult(lines.join("\n") || `No ${input.status} Calendly meetings in the window.`, `${events.length} Calendly meeting(s)`);
      },
    }),
  ],
  selfTest: (ctx) =>
    timedTest(async () => {
      const u = await me(ctx);
      return `Authenticated as ${String(u.name)} (${String(u.email)}).`;
    }),
};
