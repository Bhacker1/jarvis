// calendar_app connector — the local Calendar.app (distinct from Google Calendar).
import { z } from "zod/v4";
import type { Connector } from "@jarvis/core";
import { parseDateInput } from "../../_util/sys-dates";
import { AS_JOIN_HELPERS, AS_MKDATE_HANDLER, asDate, asString, runOsa, splitRows } from "../../_util/sys-osa";
import { appleAppSelfTest, appleAppStatus, automationRequirement } from "../../_util/sys-apple";
import { defineTool, errorResult, textResult } from "../../_util/sys-result";

const UpcomingInput = z.object({
  days: z.number().int().min(1).max(60).default(7).describe("How many days ahead to look (default 7)."),
  calendars: z.array(z.string()).optional().describe("Only these calendar names (default: all)."),
  limit: z.number().int().min(1).max(200).default(50).describe("Max events (default 50)."),
});

const CreateInput = z.object({
  title: z.string().min(1).max(300).describe("Event title."),
  start: z.string().min(1).describe("Start date/time: ISO 8601, 'YYYY-MM-DD HH:mm', 'tomorrow 14:00'."),
  end: z.string().optional().describe("End date/time (default: start + durationMinutes)."),
  durationMinutes: z.number().int().min(5).max(24 * 60 * 14).default(60).describe("Used when `end` is omitted (default 60)."),
  calendar: z.string().optional().describe("Calendar name (default: the first writable calendar)."),
  location: z.string().max(500).optional().describe("Location text."),
  notes: z.string().max(5000).optional().describe("Notes/description."),
  allDay: z.boolean().default(false).describe("All-day event (uses the date part of start/end)."),
  alertMinutesBefore: z.number().int().min(0).max(7 * 24 * 60).optional().describe("Add a display alarm N minutes before."),
});

export const buildListCalendarsScript = () => `${AS_JOIN_HELPERS}
tell application "Calendar"
  set out to ""
  repeat with c in calendars
    set out to out & (my __str(name of c)) & (my __sep()) & (my __str(writable of c)) & (my __row())
  end repeat
  return out
end tell`;

export function buildUpcomingScript(input: z.output<typeof UpcomingInput>, now: Date = new Date()): string {
  const start = new Date(now);
  start.setSeconds(0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + input.days);
  const calFilter = input.calendars?.length ? `if (name of c) is in {${input.calendars.map(asString).join(", ")}} then` : "if true then";
  return `${AS_JOIN_HELPERS}${AS_MKDATE_HANDLER}
set d1 to ${asDate(start)}
set d2 to ${asDate(end)}
tell application "Calendar"
  set out to ""
  set total to 0
  repeat with c in calendars
    ${calFilter}
      set evs to (events of c whose start date ≥ d1 and start date ≤ d2)
      repeat with e in evs
        if total < ${input.limit} then
          set out to out & (my __str(uid of e)) & (my __sep()) & (my __str(name of c)) & (my __sep()) & (my __iso(start date of e)) & (my __sep()) & (my __iso(end date of e)) & (my __sep()) & (my __str(allday event of e)) & (my __sep()) & (my __str(summary of e)) & (my __sep()) & (my __str(location of e)) & (my __row())
          set total to total + 1
        end if
      end repeat
    end if
  end repeat
  return out
end tell`;
}

export function buildCreateScript(input: z.output<typeof CreateInput>, start: Date, end: Date): string {
  const props: string[] = [`summary:${asString(input.title)}`, `start date:${asDate(start)}`, `end date:${asDate(end)}`];
  if (input.location) props.push(`location:${asString(input.location)}`);
  if (input.notes) props.push(`description:${asString(input.notes)}`);
  if (input.allDay) props.push("allday event:true");
  const target = input.calendar ? `calendar ${asString(input.calendar)}` : "(first calendar whose writable is true)";
  const alarm = input.alertMinutesBefore !== undefined ? `\n  tell ev to make new display alarm at end with properties {trigger interval:-${input.alertMinutesBefore}}` : "";
  return `${AS_MKDATE_HANDLER}
tell application "Calendar"
  set theCal to ${target}
  set ev to make new event at end of events of theCal with properties {${props.join(", ")}}${alarm}
  return (uid of ev) & (character id 31) & (name of theCal)
end tell`;
}

export const calendarAppConnector: Connector = {
  id: "calendar_app",
  name: "Calendar (Mac)",
  category: "apple",
  description: "The Mac's Calendar.app (iCloud/Exchange/local calendars): list upcoming events and create events. Distinct from the Google Calendar connector.",
  icon: "calendar",
  requirements: [automationRequirement("Calendar")],
  guidance: "Use calendar_app_* for the user's Apple/iCloud calendars; use the Google connector for Google Calendar. Times are local. calendar_app_list_upcoming can be slow on calendars with years of history — keep `days` small.",
  status: () => appleAppStatus("Calendar"),
  tools: () => [
    defineTool({
      name: "calendar_app_list_calendars",
      description: "List the calendars in Calendar.app and whether each is writable.",
      inputSchema: z.object({}),
      risk: "read",
      async run(ctx) {
        const r = await runOsa(buildListCalendarsScript(), { app: "Calendar", timeoutMs: 60_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Calendar error: ${r.error}`);
        const rows = splitRows(r.output);
        return textResult(rows.length ? rows.map(([n, w]) => `${n}${w === "true" ? "" : " (read-only)"}`).join("\n") : "No calendars.", `${rows.length} calendars`);
      },
    }),
    defineTool({
      name: "calendar_app_list_upcoming",
      description: "List events starting in the next N days (default 7) from Calendar.app, optionally limited to named calendars. Returns start/end, calendar, title, location and the event uid.",
      inputSchema: UpcomingInput,
      risk: "read",
      async run(ctx, input) {
        const r = await runOsa(buildUpcomingScript(input), { app: "Calendar", timeoutMs: 180_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Calendar error: ${r.error}`);
        const rows = splitRows(r.output).sort((a, b) => (a[2] ?? "").localeCompare(b[2] ?? ""));
        const text = rows.length
          ? rows
              .map(([uid, cal, s, e, allDay, title, loc]) => {
                const when = allDay === "true" ? `${s?.slice(0, 10)} (all day)` : `${s?.slice(0, 16).replace("T", " ")}–${e?.slice(11, 16)}`;
                return `${when}  ${title} [${cal}]${loc ? ` @ ${loc}` : ""}  (uid ${uid?.slice(0, 8)}…)`;
              })
              .join("\n")
          : `No events in the next ${input.days} day(s).`;
        return textResult(text, `${rows.length} events in ${input.days}d`);
      },
    }),
    defineTool({
      name: "calendar_app_create_event",
      description: "Create an event in Calendar.app with title, start, end (or duration), optional calendar, location, notes, all-day flag and alert. Returns the new event's uid and calendar.",
      inputSchema: CreateInput,
      risk: "write",
      async run(ctx, input) {
        const start = parseDateInput(input.start);
        if (!start) return errorResult(`Could not understand start "${input.start}".`);
        let end: Date | null;
        if (input.end) {
          end = parseDateInput(input.end);
          if (!end) return errorResult(`Could not understand end "${input.end}".`);
        } else end = new Date(start.getTime() + input.durationMinutes * 60_000);
        if (input.allDay) {
          start.setHours(0, 0, 0, 0);
          end.setHours(0, 0, 0, 0);
          if (end.getTime() <= start.getTime()) end = new Date(start.getTime() + 24 * 3600_000);
        }
        if (end.getTime() <= start.getTime()) return errorResult("End must be after start.");
        const r = await runOsa(buildCreateScript(input, start, end), { app: "Calendar", timeoutMs: 60_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Could not create event: ${r.error}`);
        const [uid, cal] = r.output.split("\u001f");
        return textResult(`Created "${input.title}" on ${cal ?? input.calendar ?? "calendar"}: ${start.toLocaleString()} → ${end.toLocaleString()}${input.location ? ` @ ${input.location}` : ""} (uid ${uid}).`, `event: ${input.title}`);
      },
    }),
  ],
  selfTest: () => appleAppSelfTest("Calendar"),
};
