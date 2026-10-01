// reminders connector — Reminders.app: lists, due/incomplete reminders, create, complete.
import { z } from "zod/v4";
import type { Connector } from "@jarvis/core";
import { parseDateInput } from "../../_util/sys-dates";
import { AS_JOIN_HELPERS, AS_MKDATE_HANDLER, asDate, asString, runOsa, splitRows } from "../../_util/sys-osa";
import { appleAppSelfTest, appleAppStatus, automationRequirement } from "../../_util/sys-apple";
import { defineTool, errorResult, textResult } from "../../_util/sys-result";

const ListRemindersInput = z.object({
  list: z.string().optional().describe("Only this Reminders list (default: all lists)."),
  includeCompleted: z.boolean().default(false).describe("Include completed reminders (default: only incomplete)."),
  dueWithinDays: z.number().int().min(0).max(365).optional().describe("Only reminders due within N days from now (0 = due today or overdue). Omit for all."),
  limit: z.number().int().min(1).max(200).default(50).describe("Max reminders (default 50)."),
});

const CreateInput = z.object({
  name: z.string().min(1).max(300).describe("Reminder title."),
  list: z.string().optional().describe("List to add it to (default: the default list)."),
  due: z.string().optional().describe("Due date/time: ISO 8601, 'YYYY-MM-DD HH:mm', 'tomorrow 9:00', 'today 5pm'."),
  notes: z.string().max(5000).optional().describe("Notes/body."),
  priority: z.enum(["none", "low", "medium", "high"]).default("none").describe("Priority flag."),
});

const CompleteInput = z.object({
  name: z.string().min(1).describe("Exact (or unique substring) title of the reminder to mark complete."),
  list: z.string().optional().describe("List to search in (recommended when titles repeat)."),
});

const PRIORITY: Record<z.output<typeof CreateInput>["priority"], number> = { none: 0, high: 1, medium: 5, low: 9 };

export const buildListListsScript = () => `${AS_JOIN_HELPERS}
tell application "Reminders"
  set out to ""
  repeat with l in lists
    set out to out & (my __str(name of l)) & (my __sep()) & (my __str(count of (reminders of l whose completed is false))) & (my __row())
  end repeat
  return out
end tell`;

export function buildListRemindersScript(input: z.output<typeof ListRemindersInput>, now: Date = new Date()): string {
  const scope = input.list ? `reminders of list ${asString(input.list)}` : "reminders";
  const conds: string[] = [];
  if (!input.includeCompleted) conds.push("completed is false");
  let dueClause = "";
  if (input.dueWithinDays !== undefined) {
    const until = new Date(now);
    until.setDate(until.getDate() + input.dueWithinDays);
    until.setHours(23, 59, 59, 0);
    conds.push(`due date ≤ ${asDate(until)}`);
    dueClause = ` (due within ${input.dueWithinDays} day(s))`;
  }
  const where = conds.length ? ` whose ${conds.join(" and ")}` : "";
  return `${AS_JOIN_HELPERS}${AS_MKDATE_HANDLER}
tell application "Reminders"
  set hits to (${scope}${where})
  set n to count of hits
  if n > ${input.limit} then set n to ${input.limit}
  set out to ""
  repeat with i from 1 to n
    set r to item i of hits
    set lname to ""
    try
      set lname to name of container of r
    end try
    set out to out & (my __str(name of r)) & (my __sep()) & lname & (my __sep()) & (my __iso(due date of r)) & (my __sep()) & (my __str(completed of r)) & (my __sep()) & (my __str(priority of r)) & (my __sep()) & (my __str(body of r)) & (my __row())
  end repeat
  return out
end tell
-- ${dueClause}`;
}

export function buildCreateScript(input: z.output<typeof CreateInput>, due: Date | null): string {
  const props: string[] = [`name:${asString(input.name)}`];
  if (input.notes) props.push(`body:${asString(input.notes)}`);
  if (input.priority !== "none") props.push(`priority:${PRIORITY[input.priority]}`);
  if (due) props.push(`due date:${asDate(due)}`, `remind me date:${asDate(due)}`);
  const target = input.list ? `list ${asString(input.list)}` : "default list";
  return `${AS_MKDATE_HANDLER}
tell application "Reminders"
  set r to make new reminder at end of reminders of ${target} with properties {${props.join(", ")}}
  return name of r
end tell`;
}

export function buildCompleteScript(input: z.output<typeof CompleteInput>): string {
  const scope = input.list ? `reminders of list ${asString(input.list)}` : "reminders";
  return `tell application "Reminders"
  set hits to (${scope} whose completed is false and name is ${asString(input.name)})
  if (count of hits) is 0 then set hits to (${scope} whose completed is false and name contains ${asString(input.name)})
  if (count of hits) is 0 then error "No incomplete reminder matching ${input.name.replace(/"/g, '\\"')}" number 9003
  if (count of hits) > 1 then error "Ambiguous: " & (count of hits) & " reminders match; give the exact name and list" number 9004
  set r to item 1 of hits
  set completed of r to true
  return name of r
end tell`;
}

export const remindersConnector: Connector = {
  id: "reminders",
  name: "Reminders",
  category: "apple",
  description: "Apple Reminders: see lists, due and open reminders, add reminders with due dates, and tick them off.",
  icon: "check-square",
  requirements: [automationRequirement("Reminders")],
  guidance: "reminders_list with dueWithinDays=0 answers 'what's due today?'. reminders_create needs a parseable `due` ('tomorrow 9:00' is fine). Marking complete is irreversible from here — confirm the exact title when several match.",
  status: () => appleAppStatus("Reminders"),
  tools: () => [
    defineTool({
      name: "reminders_list_lists",
      description: "List the user's Reminders lists with the count of open reminders in each.",
      inputSchema: z.object({}),
      risk: "read",
      async run(ctx) {
        const r = await runOsa(buildListListsScript(), { app: "Reminders", timeoutMs: 60_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Reminders error: ${r.error}`);
        const rows = splitRows(r.output);
        return textResult(rows.length ? rows.map(([name, n]) => `${name} (${n} open)`).join("\n") : "No lists.", `${rows.length} lists`);
      },
    }),
    defineTool({
      name: "reminders_list",
      description: "List reminders (incomplete by default) across all lists or one list, optionally only those due within N days (0 = today/overdue). Returns title, list, due date, priority and notes.",
      inputSchema: ListRemindersInput,
      risk: "read",
      async run(ctx, input) {
        const r = await runOsa(buildListRemindersScript(input), { app: "Reminders", timeoutMs: 120_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Reminders error: ${r.error}`);
        const rows = splitRows(r.output);
        const now = Date.now();
        const text = rows.length
          ? rows
              .map(([name, list, due, done, prio, body]) => {
                const overdue = due && new Date(due).getTime() < now && done === "false" ? " ⚠ overdue" : "";
                return `${done === "true" ? "☑" : "☐"} ${name}${list ? ` [${list}]` : ""}${due ? ` — due ${due.slice(0, 16).replace("T", " ")}${overdue}` : ""}${prio && prio !== "0" ? ` (priority ${prio})` : ""}${body ? `\n   ${body.replace(/\n+/g, " ").slice(0, 200)}` : ""}`;
              })
              .join("\n")
          : "No matching reminders.";
        return textResult(text, `${rows.length} reminders`);
      },
    }),
    defineTool({
      name: "reminders_create",
      description: "Create a reminder with an optional due date/time, notes and priority, in a chosen list (or the default list). Returns the created title.",
      inputSchema: CreateInput,
      risk: "write",
      async run(ctx, input) {
        let due: Date | null = null;
        if (input.due) {
          due = parseDateInput(input.due);
          if (!due) return errorResult(`Could not understand due date "${input.due}". Use ISO 8601 or 'YYYY-MM-DD HH:mm'.`);
        }
        const r = await runOsa(buildCreateScript(input, due), { app: "Reminders", timeoutMs: 30_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Could not create reminder: ${r.error}`);
        return textResult(`Reminder "${r.output || input.name}" created${input.list ? ` in ${input.list}` : ""}${due ? `, due ${due.toLocaleString()}` : ""}.`, `reminder: ${input.name}`);
      },
    }),
    defineTool({
      name: "reminders_complete",
      description: "Mark an open reminder as completed by its exact title (or a unique substring), optionally within one list. Fails if ambiguous.",
      inputSchema: CompleteInput,
      risk: "write",
      async run(ctx, input) {
        const r = await runOsa(buildCompleteScript(input), { app: "Reminders", timeoutMs: 60_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Could not complete reminder: ${r.error}`);
        return textResult(`Completed "${r.output || input.name}".`, `completed: ${input.name}`);
      },
    }),
  ],
  selfTest: () => appleAppSelfTest("Reminders"),
};
