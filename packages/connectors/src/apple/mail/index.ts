// mail connector — Mail.app via AppleScript: list inbox, search, read, send.
import { z } from "zod/v4";
import type { Connector } from "@jarvis/core";
import { AS_JOIN_HELPERS, asString, runOsa, splitRows } from "../../_util/sys-osa";
import { appleAppSelfTest, appleAppStatus, automationRequirement } from "../../_util/sys-apple";
import { defineTool, errorResult, textResult } from "../../_util/sys-result";

const ListInput = z.object({
  limit: z.number().int().min(1).max(100).default(20).describe("How many messages to return (default 20, newest first)."),
  unreadOnly: z.boolean().default(false).describe("Only unread messages."),
  mailbox: z.string().default("inbox").describe("'inbox' (default, all accounts) or a mailbox name like 'Sent', 'Archive', 'Drafts'."),
  account: z.string().optional().describe("Restrict to one account by name (as shown in Mail's sidebar)."),
});

const SearchInput = z.object({
  query: z.string().min(1).describe("Text to look for in subject or sender (case-insensitive substring)."),
  field: z.enum(["any", "subject", "sender", "content"]).default("any").describe("Where to match: any (subject or sender, fast), subject, sender, or content (slow: loads bodies)."),
  limit: z.number().int().min(1).max(100).default(20).describe("Max results (default 20)."),
  mailbox: z.string().default("inbox").describe("'inbox' (default) or a mailbox name."),
  account: z.string().optional().describe("Restrict to one account."),
});

const ReadInput = z.object({
  id: z.number().int().positive().describe("Message id from mail_list_inbox / mail_search."),
  mailbox: z.string().default("inbox").describe("Mailbox the id came from (default inbox)."),
  account: z.string().optional().describe("Account the id came from (recommended, ids are per-account)."),
  maxChars: z.number().int().min(200).max(20_000).default(8000).describe("Truncate the body beyond this (default 8000)."),
});

const SendInput = z.object({
  to: z.array(z.string().email()).min(1).describe("Recipient email addresses."),
  subject: z.string().min(1).max(500).describe("Subject line."),
  body: z.string().min(1).max(100_000).describe("Plain-text body."),
  cc: z.array(z.string().email()).optional().describe("CC addresses."),
  bcc: z.array(z.string().email()).optional().describe("BCC addresses."),
  from: z.string().optional().describe("Sender address to use (one of the user's Mail accounts). Default: Mail's default account."),
  attachments: z.array(z.string()).optional().describe("Absolute file paths to attach."),
});

function mailboxRef(mailbox: string, account?: string): string {
  if (mailbox.toLowerCase() === "inbox") return account ? `mailbox "INBOX" of account ${asString(account)}` : "inbox";
  return account ? `mailbox ${asString(mailbox)} of account ${asString(account)}` : `mailbox ${asString(mailbox)}`;
}

/** Common row emitter: id, date (ISO), sender, subject, read flag, account. */
const ROW_HANDLER = `
on __mailrow(m)
  tell application "Mail"
    set acct to ""
    try
      set acct to name of account of mailbox of m
    end try
    return (my __str(id of m)) & (my __sep()) & (my __iso(date received of m)) & (my __sep()) & (my __str(sender of m)) & (my __sep()) & (my __str(subject of m)) & (my __sep()) & (my __str(read status of m)) & (my __sep()) & acct & (my __row())
  end tell
end __mailrow`;

export function buildListScript(input: z.output<typeof ListInput>): string {
  const box = mailboxRef(input.mailbox, input.account);
  const filter = input.unreadOnly ? " whose read status is false" : "";
  return `${AS_JOIN_HELPERS}${ROW_HANDLER}
tell application "Mail"
  set theMsgs to (messages of ${box}${filter})
  set n to count of theMsgs
  if n > ${input.limit} then set n to ${input.limit}
  set out to ""
  repeat with i from 1 to n
    set out to out & (my __mailrow(item i of theMsgs))
  end repeat
  return out
end tell`;
}

export function buildSearchScript(input: z.output<typeof SearchInput>): string {
  const box = mailboxRef(input.mailbox, input.account);
  const q = asString(input.query);
  const where =
    input.field === "subject" ? `subject contains ${q}` : input.field === "sender" ? `sender contains ${q}` : input.field === "content" ? `content contains ${q}` : `(subject contains ${q} or sender contains ${q})`;
  return `${AS_JOIN_HELPERS}${ROW_HANDLER}
tell application "Mail"
  set theMsgs to (messages of ${box} whose ${where})
  set n to count of theMsgs
  if n > ${input.limit} then set n to ${input.limit}
  set out to ""
  repeat with i from 1 to n
    set out to out & (my __mailrow(item i of theMsgs))
  end repeat
  return out
end tell`;
}

export function buildReadScript(input: z.output<typeof ReadInput>): string {
  const box = mailboxRef(input.mailbox, input.account);
  return `${AS_JOIN_HELPERS}
tell application "Mail"
  set theMsgs to (messages of ${box} whose id is ${input.id})
  if (count of theMsgs) is 0 then error "No message with id ${input.id} in ${input.mailbox}" number 9001
  set m to item 1 of theMsgs
  set toList to {}
  repeat with r in to recipients of m
    set end of toList to (my __str(address of r))
  end repeat
  set ccList to {}
  repeat with r in cc recipients of m
    set end of ccList to (my __str(address of r))
  end repeat
  set attNames to {}
  repeat with a in mail attachments of m
    set end of attNames to (my __str(name of a))
  end repeat
  set body to (my __str(content of m))
  if (length of body) > ${input.maxChars} then set body to (text 1 thru ${input.maxChars} of body) & "…[truncated]"
  return (my __str(subject of m)) & (my __sep()) & (my __str(sender of m)) & (my __sep()) & (my __join(toList, ", ")) & (my __sep()) & (my __join(ccList, ", ")) & (my __sep()) & (my __iso(date received of m)) & (my __sep()) & (my __join(attNames, ", ")) & (my __sep()) & body
end tell`;
}

export function buildSendScript(input: z.output<typeof SendInput>): string {
  const recips = (kind: string, list?: string[]) => (list ?? []).map((a) => `    make new ${kind} at end of ${kind}s with properties {address:${asString(a)}}`).join("\n");
  const atts = (input.attachments ?? []).map((p) => `    make new attachment with properties {file name:(POSIX file ${asString(p)})} at after the last paragraph`).join("\n");
  return `tell application "Mail"
  set newMsg to make new outgoing message with properties {subject:${asString(input.subject)}, content:${asString(input.body)}, visible:false${input.from ? `, sender:${asString(input.from)}` : ""}}
  tell newMsg
${recips("to recipient", input.to)}
${recips("cc recipient", input.cc)}
${recips("bcc recipient", input.bcc)}
${atts}
    send
  end tell
  return "sent"
end tell`;
}

function renderRows(rows: string[][]): string {
  if (!rows.length) return "No messages.";
  return rows
    .map((r) => {
      const [id, iso, sender, subject, read, acct] = r;
      return `#${id} ${iso?.slice(0, 16).replace("T", " ")} ${read === "false" ? "● " : ""}${sender} — ${subject}${acct ? ` [${acct}]` : ""}`;
    })
    .join("\n");
}

export const mailConnector: Connector = {
  id: "mail",
  name: "Mail",
  category: "apple",
  description: "Apple Mail: list and search the inbox, read a message, and send email from the user's accounts.",
  icon: "mail",
  requirements: [automationRequirement("Mail")],
  guidance:
    "Mail.app must be running for these to work quickly (it launches automatically otherwise). mail_list_inbox / mail_search return ids; pass the id AND account to mail_read. send_mail leaves the machine and requires approval — show the recipient, subject and body when asking. Prefer the Gmail connector when the user's Google account is connected; use this for other accounts or when offline-composed mail is preferred.",
  status: () => appleAppStatus("Mail"),
  tools: () => [
    defineTool({
      name: "mail_list_inbox",
      description: "List the newest messages in Mail.app's inbox (or another mailbox): id, received time, sender, subject, unread marker (●) and account. Use unreadOnly=true for a quick 'anything new?' check.",
      inputSchema: ListInput,
      risk: "read",
      async run(ctx, input) {
        const r = await runOsa(buildListScript(input), { app: "Mail", timeoutMs: 60_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Mail error: ${r.error}`);
        const rows = splitRows(r.output);
        return textResult(renderRows(rows), `${rows.length} messages in ${input.mailbox}`);
      },
    }),
    defineTool({
      name: "mail_search",
      description: "Search Mail.app messages by subject, sender or body text (substring). field=content is slow on big mailboxes; prefer any/subject/sender. Returns ids for mail_read.",
      inputSchema: SearchInput,
      risk: "read",
      async run(ctx, input) {
        const r = await runOsa(buildSearchScript(input), { app: "Mail", timeoutMs: 120_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Mail search error: ${r.error}`);
        const rows = splitRows(r.output);
        return textResult(rows.length ? renderRows(rows) : `No messages matching "${input.query}" in ${input.mailbox}.`, `${rows.length} matches for "${input.query}"`);
      },
    }),
    defineTool({
      name: "mail_read",
      description: "Read one message by id (from mail_list_inbox/mail_search): subject, from, to, cc, date, attachment names and the plain-text body (truncated at maxChars).",
      inputSchema: ReadInput,
      risk: "read",
      async run(ctx, input) {
        const r = await runOsa(buildReadScript(input), { app: "Mail", timeoutMs: 60_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Mail read error: ${r.error}`);
        const [subject, sender, to, cc, iso, atts, body] = r.output.split("\u001f");
        const head = [`Subject: ${subject}`, `From: ${sender}`, `To: ${to}`, cc ? `Cc: ${cc}` : "", `Date: ${iso}`, atts ? `Attachments: ${atts}` : ""].filter(Boolean).join("\n");
        return textResult(`${head}\n\n${(body ?? "").trim()}`, `read mail #${input.id}: ${subject}`);
      },
    }),
    defineTool({
      name: "send_mail",
      description: "Compose and send an email through Mail.app (plain text, optional cc/bcc/attachments, optional sending account). Leaves the machine — requires approval. Returns 'sent'.",
      inputSchema: SendInput,
      risk: "send",
      async run(ctx, input) {
        ctx.log("info", "send_mail", { to: input.to.length, subject: input.subject.slice(0, 80), attachments: input.attachments?.length ?? 0 });
        const r = await runOsa(buildSendScript(input), { app: "Mail", timeoutMs: 60_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Could not send: ${r.error}`);
        return textResult(`Email "${input.subject}" sent to ${input.to.join(", ")}${input.cc?.length ? ` (cc ${input.cc.join(", ")})` : ""}.`, `mail → ${input.to[0]}${input.to.length > 1 ? ` +${input.to.length - 1}` : ""}`);
      },
    }),
  ],
  selfTest: () => appleAppSelfTest("Mail"),
};

