// Host connector: Mark I CRM (contacts + deals) over apps/daemon/src/db/repo.ts.
import { z } from "zod/v4";
import type { Connector, Tool } from "@jarvis/core";
import { DEAL_STAGES, type Contact, type Deal } from "@jarvis/shared";
import * as repo from "../../db/repo";
import { defineTool, fmtWhen, jsonResult, matchesQuery, parseWhen, ready, resolveId, textResult, userTz } from "./_util";

const StageSchema = z.enum(["lead", "contacted", "proposal", "won", "lost"]);

export function renderContact(c: Contact): string {
  const bits = [c.company, c.email, c.phone, c.tags?.length ? `#${c.tags.join(" #")}` : null].filter(Boolean);
  return `• ${c.name} (id ${c.id.slice(0, 8)})${bits.length ? ` — ${bits.join(", ")}` : ""}${c.notes ? `\n   ${c.notes.slice(0, 160)}` : ""}`;
}

export function renderDeal(d: Deal, tz?: string): string {
  const bits = [d.stage, d.value != null ? `$${d.value.toLocaleString()}` : null, d.contactName ? `with ${d.contactName}` : null, d.nextAction ? `next: ${d.nextAction}${d.nextActionAt ? ` (${fmtWhen(d.nextActionAt, tz)})` : ""}` : null].filter(Boolean);
  return `• ${d.title} (id ${d.id.slice(0, 8)}) — ${bits.join(", ")}`;
}

function resolveContactRef(ref: string | undefined | null): Contact | null {
  if (!ref) return null;
  const contacts = repo.listContacts();
  try {
    return resolveId(contacts, ref, "Contact");
  } catch {
    const needle = ref.trim().toLowerCase();
    const byName = contacts.filter((c) => c.name.toLowerCase() === needle || (c.email ?? "").toLowerCase() === needle);
    if (byName.length === 1) return byName[0]!;
    throw new Error(byName.length > 1 ? `contact "${ref}" is ambiguous` : `contact "${ref}" not found`);
  }
}

export function crmTools(): Tool[] {
  return [
    defineTool({
      name: "list_contacts",
      description: "Search the user's CRM contacts by name, company, email, phone, tag or notes. Returns matches with ids.",
      inputSchema: z.object({
        q: z.string().max(200).optional().describe("Substring filter; omit for all."),
        limit: z.number().int().min(1).max(200).default(50),
      }),
      risk: "read",
      run(_ctx, input) {
        const list = repo.listContacts().filter((c) => matchesQuery(c as unknown as Record<string, unknown>, input.q, ["name", "company", "email", "phone", "notes", "tags"])).slice(0, input.limit);
        if (!list.length) return textResult("No matching contacts.", "no contacts");
        return { content: [{ type: "text", text: list.map(renderContact).join("\n") }, { type: "json", value: list }], summary: `${list.length} contact${list.length === 1 ? "" : "s"}` };
      },
    }),
    defineTool({
      name: "create_contact",
      description: "Add a CRM contact. Returns the created contact.",
      inputSchema: z.object({
        name: z.string().min(1).max(200),
        email: z.string().max(200).optional(),
        phone: z.string().max(60).optional(),
        company: z.string().max(200).optional(),
        notes: z.string().max(4000).optional(),
        tags: z.array(z.string().min(1).max(40)).max(20).optional(),
      }),
      risk: "write",
      run(ctx, input) {
        const dupe = repo.listContacts().find((c) => (input.email && c.email && c.email.toLowerCase() === input.email.toLowerCase()) || c.name.toLowerCase() === input.name.trim().toLowerCase());
        if (dupe) return jsonResult({ existing: true, contact: dupe }, `Contact "${dupe.name}" already exists`);
        const contact = repo.createContact({
          name: input.name.trim(),
          email: input.email ?? null,
          phone: input.phone ?? null,
          company: input.company ?? null,
          notes: input.notes ?? null,
          tags: input.tags ?? null,
          source: ctx.actor.kind === "agent" ? "jarvis" : ctx.actor.kind,
        });
        return jsonResult(contact, `Added contact "${contact.name}"`);
      },
    }),
    defineTool({
      name: "update_contact",
      description: "Update fields on an existing CRM contact (id or ≥6-char id prefix). Only the fields given are changed; pass an empty string to clear one.",
      inputSchema: z.object({
        id: z.string().min(1),
        name: z.string().min(1).max(200).optional(),
        email: z.string().max(200).optional(),
        phone: z.string().max(60).optional(),
        company: z.string().max(200).optional(),
        notes: z.string().max(4000).optional().describe("Replaces the notes; use appendNote to add."),
        appendNote: z.string().max(2000).optional().describe("Appended to the existing notes with a timestamp."),
        tags: z.array(z.string().min(1).max(40)).max(20).optional(),
      }),
      risk: "write",
      run(_ctx, input) {
        const c = resolveId(repo.listContacts(), input.id, "Contact");
        const patch: Record<string, unknown> = {};
        for (const k of ["name", "email", "phone", "company", "notes"] as const) {
          if (input[k] !== undefined) patch[k] = input[k] === "" ? (k === "name" ? c.name : null) : input[k];
        }
        if (input.tags !== undefined) patch.tags = input.tags.length ? input.tags : null;
        if (input.appendNote) {
          const stamp = new Date().toISOString().slice(0, 10);
          patch.notes = `${(patch.notes as string | null | undefined) ?? c.notes ?? ""}${c.notes || patch.notes ? "\n" : ""}[${stamp}] ${input.appendNote.trim()}`;
        }
        if (!Object.keys(patch).length) throw new Error("nothing to update");
        repo.updateContact(c.id, patch);
        const updated = repo.getContact(c.id)!;
        return jsonResult(updated, `Updated contact "${updated.name}"`);
      },
    }),
    defineTool({
      name: "delete_contact",
      description: "Permanently delete a CRM contact. Deals linked to it keep their record but lose the link.",
      inputSchema: z.object({ id: z.string().min(1) }),
      risk: "destructive",
      run(_ctx, input) {
        const c = resolveId(repo.listContacts(), input.id, "Contact");
        repo.deleteContact(c.id);
        return textResult(`Deleted contact "${c.name}".`, `Deleted "${c.name}"`);
      },
    }),
    defineTool({
      name: "list_deals",
      description: "List CRM deals (pipeline), optionally by stage or text. Returns ids, stage, value, contact and next action.",
      inputSchema: z.object({
        stage: z.enum(["lead", "contacted", "proposal", "won", "lost", "open", "all"]).default("open").describe("open = not won/lost."),
        q: z.string().max(200).optional(),
        limit: z.number().int().min(1).max(200).default(50),
      }),
      risk: "read",
      run(ctx, input) {
        const list = repo
          .listDeals()
          .filter((d) => (input.stage === "all" ? true : input.stage === "open" ? d.stage !== "won" && d.stage !== "lost" : d.stage === input.stage))
          .filter((d) => matchesQuery(d as unknown as Record<string, unknown>, input.q, ["title", "contactName", "nextAction", "stage"]))
          .slice(0, input.limit);
        if (!list.length) return textResult("No matching deals.", "no deals");
        const tz = userTz(ctx);
        const total = list.reduce((a, d) => a + (d.value ?? 0), 0);
        return {
          content: [{ type: "text", text: `${list.map((d) => renderDeal(d, tz)).join("\n")}\nTotal value: $${total.toLocaleString()}` }, { type: "json", value: list }],
          summary: `${list.length} deal${list.length === 1 ? "" : "s"}`,
        };
      },
    }),
    defineTool({
      name: "create_deal",
      description: "Create a CRM deal, optionally linked to a contact (id, prefix, exact name or email).",
      inputSchema: z.object({
        title: z.string().min(1).max(200),
        contact: z.string().max(200).optional().describe("Contact id / prefix / exact name / email."),
        stage: StageSchema.default("lead"),
        value: z.number().min(0).optional().describe("Deal value in dollars."),
        nextAction: z.string().max(300).optional(),
        nextActionAt: z.union([z.string(), z.number()]).optional().describe("ISO date/time or epoch ms."),
      }),
      risk: "write",
      run(_ctx, input) {
        const contact = resolveContactRef(input.contact);
        const nextActionAt = parseWhen(input.nextActionAt);
        const deal = repo.createDeal({ title: input.title.trim(), contactId: contact?.id ?? null, stage: input.stage, value: input.value ?? null, nextAction: input.nextAction ?? null, nextActionAt });
        return jsonResult(deal, `Created deal "${deal.title}" (${deal.stage})`);
      },
    }),
    defineTool({
      name: "update_deal",
      description: `Update a CRM deal: move its stage (${DEAL_STAGES.join(" → ")}), change value, contact or next action.`,
      inputSchema: z.object({
        id: z.string().min(1),
        title: z.string().min(1).max(200).optional(),
        stage: StageSchema.optional(),
        value: z.number().min(0).nullable().optional(),
        contact: z.string().max(200).nullable().optional().describe("Contact ref; null unlinks."),
        nextAction: z.string().max(300).nullable().optional(),
        nextActionAt: z.union([z.string(), z.number()]).nullable().optional(),
      }),
      risk: "write",
      run(_ctx, input) {
        const d = resolveId(repo.listDeals(), input.id, "Deal");
        const patch: Record<string, unknown> = {};
        if (input.title !== undefined) patch.title = input.title.trim();
        if (input.stage !== undefined) patch.stage = input.stage;
        if (input.value !== undefined) patch.value = input.value;
        if (input.contact !== undefined) patch.contactId = input.contact === null ? null : resolveContactRef(input.contact)?.id ?? null;
        if (input.nextAction !== undefined) patch.nextAction = input.nextAction;
        if (input.nextActionAt !== undefined) patch.nextActionAt = input.nextActionAt === null ? null : parseWhen(input.nextActionAt);
        if (!Object.keys(patch).length) throw new Error("nothing to update");
        repo.updateDeal(d.id, patch);
        const updated = repo.getDeal(d.id)!;
        return jsonResult(updated, `Updated deal "${updated.title}"${input.stage ? ` → ${input.stage}` : ""}`);
      },
    }),
    defineTool({
      name: "delete_deal",
      description: "Permanently delete a CRM deal. Prefer moving it to 'lost' unless the user wants it gone.",
      inputSchema: z.object({ id: z.string().min(1) }),
      risk: "destructive",
      run(_ctx, input) {
        const d = resolveId(repo.listDeals(), input.id, "Deal");
        repo.deleteDeal(d.id);
        return textResult(`Deleted deal "${d.title}".`, `Deleted "${d.title}"`);
      },
    }),
  ];
}

export const crmConnector: Connector = {
  id: "crm",
  name: "CRM",
  category: "business",
  icon: "briefcase",
  description: "The user's built-in contacts + deal pipeline (lead → contacted → proposal → won/lost).",
  requirements: [],
  guidance: "The CRM holds the user's business contacts and deals. Look contacts up with list_contacts before creating duplicates; when the user reports progress on a deal, update its stage and nextAction in one update_deal call and confirm briefly.",
  status: () => {
    try {
      const contacts = repo.listContacts().length;
      const open = repo.listDeals().filter((d) => d.stage !== "won" && d.stage !== "lost").length;
      return ready(`${contacts} contact${contacts === 1 ? "" : "s"}, ${open} open deal${open === 1 ? "" : "s"}`);
    } catch (e) {
      return { state: "error", detail: (e as Error).message };
    }
  },
  tools: () => crmTools(),
  async selfTest() {
    const t0 = Date.now();
    try {
      return { ok: true, detail: `${repo.listContacts().length} contacts, ${repo.listDeals().length} deals`, durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
};
