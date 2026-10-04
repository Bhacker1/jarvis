// CRM contacts, deals and tasks from the Mark I repo — one document each.
import * as repo from "../../db/repo";
import type { KnowledgeSource } from "../types";

const fmtDate = (ms?: number | null) => (ms ? new Date(ms).toISOString().slice(0, 10) : null);

export const crmSource: KnowledgeSource = {
  id: "crm",
  label: "CRM + tasks",
  cheap: true,
  status: () => ({ state: "ready" }),
  async ingest(ctx) {
    const keep = new Set<string>();
    for (const c of repo.listContacts()) {
      const ref = `contact:${c.id}`;
      keep.add(ref);
      const lines = [
        `Contact: ${c.name}`,
        c.company ? `Company: ${c.company}` : null,
        c.email ? `Email: ${c.email}` : null,
        c.phone ? `Phone: ${c.phone}` : null,
        c.tags?.length ? `Tags: ${c.tags.join(", ")}` : null,
        c.source ? `Source: ${c.source}` : null,
        c.notes ? `Notes: ${c.notes}` : null,
      ].filter(Boolean);
      ctx.upsert({ sourceRef: ref, title: `Contact: ${c.name}${c.company ? ` (${c.company})` : ""}`, text: lines.join("\n"), updatedAt: c.createdAt });
    }
    for (const d of repo.listDeals()) {
      const ref = `deal:${d.id}`;
      keep.add(ref);
      const lines = [
        `Deal: ${d.title}`,
        `Stage: ${d.stage}`,
        d.contactName ? `Contact: ${d.contactName}` : null,
        d.value != null ? `Value: ${d.value}` : null,
        d.nextAction ? `Next action: ${d.nextAction}${d.nextActionAt ? ` (by ${fmtDate(d.nextActionAt)})` : ""}` : null,
      ].filter(Boolean);
      ctx.upsert({ sourceRef: ref, title: `Deal: ${d.title} [${d.stage}]`, text: lines.join("\n"), updatedAt: d.updatedAt });
    }
    for (const t of repo.listTasks()) {
      const ref = `task:${t.id}`;
      keep.add(ref);
      const lines = [
        `Task: ${t.title}`,
        `Status: ${t.status}`,
        t.priority != null ? `Priority: ${t.priority}` : null,
        t.dueAt ? `Due: ${fmtDate(t.dueAt)}` : null,
        t.notes ? `Notes: ${t.notes}` : null,
        t.completedAt ? `Completed: ${fmtDate(t.completedAt)}` : null,
      ].filter(Boolean);
      ctx.upsert({ sourceRef: ref, title: `Task: ${t.title} [${t.status}]`, text: lines.join("\n"), updatedAt: t.completedAt ?? t.createdAt });
    }
    for (const ref of ctx.existingRefs()) if (!keep.has(ref)) ctx.remove(ref);
  },
};
