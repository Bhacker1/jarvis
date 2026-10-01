// contacts connector — Contacts.app search by name → phones/emails.
import { z } from "zod/v4";
import type { Connector } from "@jarvis/core";
import { AS_JOIN_HELPERS, asString, runOsa, splitRows } from "../../_util/sys-osa";
import { appleAppSelfTest, appleAppStatus, automationRequirement } from "../../_util/sys-apple";
import { defineTool, errorResult, jsonResult, textResult } from "../../_util/sys-result";

const Input = z.object({
  query: z.string().min(1).describe("Name (or part of it), company, email or phone fragment to search for. Case-insensitive."),
  limit: z.number().int().min(1).max(50).default(10).describe("Max people to return (default 10)."),
  format: z.enum(["text", "json"]).default("text").describe("text (default) or json."),
});

export interface ContactHit {
  name: string;
  organization: string;
  phones: { label: string; value: string }[];
  emails: { label: string; value: string }[];
  birthday: string;
}

export function buildSearchScript(input: z.output<typeof Input>): string {
  const q = asString(input.query);
  return `${AS_JOIN_HELPERS}
tell application "Contacts"
  set hits to (people whose name contains ${q} or organization contains ${q})
  if (count of hits) is 0 then
    set hits to (people whose (value of emails contains ${q}) or (value of phones contains ${q}))
  end if
  set n to count of hits
  if n > ${input.limit} then set n to ${input.limit}
  set out to ""
  repeat with i from 1 to n
    set p to item i of hits
    set phoneList to {}
    repeat with ph in phones of p
      set end of phoneList to (my __str(label of ph)) & "=" & (my __str(value of ph))
    end repeat
    set emailList to {}
    repeat with em in emails of p
      set end of emailList to (my __str(label of em)) & "=" & (my __str(value of em))
    end repeat
    set out to out & (my __str(name of p)) & (my __sep()) & (my __str(organization of p)) & (my __sep()) & (my __join(phoneList, "|")) & (my __sep()) & (my __join(emailList, "|")) & (my __sep()) & (my __iso(birth date of p)) & (my __row())
  end repeat
  return out
end tell`;
}

/** Contacts labels come back like "_$!<Mobile>!$_"; strip that noise. */
export function cleanLabel(label: string): string {
  return label.replace(/^_\$!<(.*)>!\$_$/, "$1").toLowerCase();
}

export function parseHits(rows: string[][]): ContactHit[] {
  const kv = (s: string) =>
    s
      ? s.split("|").filter(Boolean).map((p) => {
          const i = p.indexOf("=");
          return i < 0 ? { label: "", value: p } : { label: cleanLabel(p.slice(0, i)), value: p.slice(i + 1) };
        })
      : [];
  return rows.map(([name, org, phones, emails, birthday]) => ({
    name: name ?? "",
    organization: org ?? "",
    phones: kv(phones ?? ""),
    emails: kv(emails ?? ""),
    birthday: birthday ? birthday.slice(0, 10) : "",
  }));
}

export const contactsConnector: Connector = {
  id: "contacts",
  name: "Contacts",
  category: "apple",
  description: "Look up people in the Mac's Contacts: phone numbers, email addresses, company, birthday.",
  icon: "contact",
  requirements: [automationRequirement("Contacts")],
  guidance: "Always resolve a person's phone/email with contacts_search before send_imessage or send_mail. If several people match, ask the user which one rather than guessing.",
  status: () => appleAppStatus("Contacts"),
  tools: () => [
    defineTool({
      name: "contacts_search",
      description: "Search Contacts by name, company, email or phone fragment and return matching people with their labelled phone numbers and emails. Use to get a recipient for messaging/email.",
      inputSchema: Input,
      risk: "read",
      async run(ctx, input) {
        const r = await runOsa(buildSearchScript(input), { app: "Contacts", timeoutMs: 60_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Contacts error: ${r.error}`);
        const hits = parseHits(splitRows(r.output));
        if (input.format === "json") return jsonResult(hits, `${hits.length} contacts`);
        const text = hits.length
          ? hits
              .map((h) => {
                const lines = [`${h.name}${h.organization ? ` — ${h.organization}` : ""}`];
                for (const p of h.phones) lines.push(`  phone${p.label ? ` (${p.label})` : ""}: ${p.value}`);
                for (const e of h.emails) lines.push(`  email${e.label ? ` (${e.label})` : ""}: ${e.value}`);
                if (h.birthday) lines.push(`  birthday: ${h.birthday}`);
                return lines.join("\n");
              })
              .join("\n")
          : `No contacts matching "${input.query}".`;
        return textResult(text, `${hits.length} contacts for "${input.query}"`);
      },
    }),
  ],
  selfTest: () => appleAppSelfTest("Contacts"),
};
