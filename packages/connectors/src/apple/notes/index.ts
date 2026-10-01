// notes connector — Notes.app: folders, search, create, append.
import { z } from "zod/v4";
import type { Connector } from "@jarvis/core";
import { AS_JOIN_HELPERS, asString, runOsa, splitRows } from "../../_util/sys-osa";
import { appleAppSelfTest, appleAppStatus, automationRequirement } from "../../_util/sys-apple";
import { defineTool, errorResult, textResult } from "../../_util/sys-result";

const SearchInput = z.object({
  query: z.string().min(1).describe("Case-insensitive substring to match in the note title or body."),
  folder: z.string().optional().describe("Limit to one folder name."),
  limit: z.number().int().min(1).max(50).default(10).describe("Max notes to return (default 10)."),
  includeBody: z.boolean().default(true).describe("Include a plain-text excerpt of each note (first 600 chars)."),
});

const CreateInput = z.object({
  title: z.string().min(1).max(200).describe("Note title (becomes the first line)."),
  body: z.string().max(100_000).default("").describe("Note body as plain text (line breaks preserved)."),
  folder: z.string().optional().describe("Folder to create the note in (default: the default Notes folder)."),
});

const AppendInput = z.object({
  title: z.string().min(1).describe("Exact title of the existing note to append to (first match in the given/any folder)."),
  text: z.string().min(1).max(100_000).describe("Text to add at the end (plain text, line breaks preserved)."),
  folder: z.string().optional().describe("Folder to look in (speeds up the lookup)."),
});

function htmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
/** Plain text → the HTML Notes expects for `body`. */
export function toNotesHtml(text: string): string {
  return text
    .split(/\r?\n/)
    .map((l) => (l.trim() ? `<div>${htmlEscape(l)}</div>` : "<div><br></div>"))
    .join("");
}

export const buildListFoldersScript = () => `${AS_JOIN_HELPERS}
tell application "Notes"
  set out to ""
  repeat with acct in accounts
    repeat with f in folders of acct
      set out to out & (my __str(name of acct)) & (my __sep()) & (my __str(name of f)) & (my __sep()) & (my __str(count of notes of f)) & (my __row())
    end repeat
  end repeat
  return out
end tell`;

export function buildSearchScript(input: z.output<typeof SearchInput>): string {
  const q = asString(input.query);
  const scope = input.folder ? `notes of folder ${asString(input.folder)}` : "notes";
  return `${AS_JOIN_HELPERS}
tell application "Notes"
  set hits to (${scope} whose name contains ${q} or plaintext contains ${q})
  set n to count of hits
  if n > ${input.limit} then set n to ${input.limit}
  set out to ""
  repeat with i from 1 to n
    set nt to item i of hits
    set excerpt to ""
    ${input.includeBody ? `set excerpt to (my __str(plaintext of nt))\n    if (length of excerpt) > 600 then set excerpt to text 1 thru 600 of excerpt` : ""}
    set fname to ""
    try
      set fname to name of container of nt
    end try
    set out to out & (my __str(name of nt)) & (my __sep()) & fname & (my __sep()) & (my __iso(modification date of nt)) & (my __sep()) & excerpt & (my __row())
  end repeat
  return out
end tell`;
}

export function buildCreateScript(input: z.output<typeof CreateInput>): string {
  const html = `<div><h1>${htmlEscape(input.title)}</h1></div>${toNotesHtml(input.body)}`;
  const target = input.folder ? `folder ${asString(input.folder)}` : "default account";
  return `tell application "Notes"
  set nt to make new note at ${target} with properties {body:${asString(html)}}
  return name of nt
end tell`;
}

export function buildAppendScript(input: z.output<typeof AppendInput>): string {
  const scope = input.folder ? `notes of folder ${asString(input.folder)}` : "notes";
  return `tell application "Notes"
  set hits to (${scope} whose name is ${asString(input.title)})
  if (count of hits) is 0 then error "No note titled ${input.title.replace(/"/g, '\\"')}" number 9002
  set nt to item 1 of hits
  set body of nt to (body of nt) & ${asString(toNotesHtml(input.text))}
  return name of nt
end tell`;
}

export const notesConnector: Connector = {
  id: "notes",
  name: "Notes",
  category: "apple",
  description: "Apple Notes: list folders, search notes, create a note, append to an existing note.",
  icon: "notebook",
  requirements: [automationRequirement("Notes")],
  guidance: "Notes is the user's scratchpad; notes_create and notes_append are auto-approved (local). Keep titles short; put structure in the body. Notes bodies are HTML internally — pass plain text and it is converted.",
  status: () => appleAppStatus("Notes"),
  tools: () => [
    defineTool({
      name: "notes_list_folders",
      description: "List Notes folders across all accounts with their note counts.",
      inputSchema: z.object({}),
      risk: "read",
      async run(ctx) {
        const r = await runOsa(buildListFoldersScript(), { app: "Notes", timeoutMs: 60_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Notes error: ${r.error}`);
        const rows = splitRows(r.output);
        return textResult(rows.length ? rows.map(([acct, name, n]) => `${name} (${n}) — ${acct}`).join("\n") : "No folders.", `${rows.length} folders`);
      },
    }),
    defineTool({
      name: "notes_search",
      description: "Find notes whose title or text contains the query; returns title, folder, modified date and an excerpt.",
      inputSchema: SearchInput,
      risk: "read",
      async run(ctx, input) {
        const r = await runOsa(buildSearchScript(input), { app: "Notes", timeoutMs: 120_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Notes search error: ${r.error}`);
        const rows = splitRows(r.output);
        const text = rows.length
          ? rows.map(([name, folder, iso, excerpt]) => `• ${name}${folder ? ` [${folder}]` : ""} (modified ${iso?.slice(0, 10)})${excerpt ? `\n  ${excerpt.replace(/\n+/g, " ").trim()}` : ""}`).join("\n")
          : `No notes matching "${input.query}".`;
        return textResult(text, `${rows.length} notes for "${input.query}"`);
      },
    }),
    defineTool({
      name: "notes_create",
      description: "Create a new note with a title and plain-text body, optionally in a named folder. Returns the created note's name.",
      inputSchema: CreateInput,
      risk: "write",
      async run(ctx, input) {
        const r = await runOsa(buildCreateScript(input), { app: "Notes", timeoutMs: 30_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Could not create note: ${r.error}`);
        return textResult(`Created note "${r.output || input.title}"${input.folder ? ` in ${input.folder}` : ""}.`, `note created: ${input.title}`);
      },
    }),
    defineTool({
      name: "notes_append",
      description: "Append plain text to the end of an existing note found by exact title (optionally within a folder).",
      inputSchema: AppendInput,
      risk: "write",
      async run(ctx, input) {
        const r = await runOsa(buildAppendScript(input), { app: "Notes", timeoutMs: 30_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Could not append: ${r.error}`);
        return textResult(`Appended ${input.text.length} characters to "${r.output || input.title}".`, `appended to ${input.title}`);
      },
    }),
  ],
  selfTest: () => appleAppSelfTest("Notes"),
};
