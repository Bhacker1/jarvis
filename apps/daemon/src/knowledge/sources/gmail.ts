// Gmail (when Google is connected): inbox + sent for the last `knowledge.gmailDays`
// (90) days — headers + a trimmed body per message. Messages already stored
// are not re-read (idempotent by message id), so the hourly pass costs one
// search per folder plus reads for genuinely new mail.
import { gmailRead, gmailSearch, googleStatus } from "../../integrations/google";
import { getGmailDays } from "../settings";
import type { IngestDoc, KnowledgeSource } from "../types";

export const BODY_CAP = 12_000;
/** gmailSearch caps at 50 per call; two folders → ≤ 100 messages per pass. */
const PER_FOLDER = 50;

const gmailDate = (ms: number) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}`;
};

export function renderMessage(m: { id: string; headers: Record<string, string>; text: string; labels?: string[] }): IngestDoc {
  const h = m.headers;
  const subject = h.subject?.trim() || "(no subject)";
  const dateMs = h.date ? Date.parse(h.date) : NaN;
  const lines = [
    `Subject: ${subject}`,
    h.from ? `From: ${h.from}` : null,
    h.to ? `To: ${h.to}` : null,
    h.cc ? `Cc: ${h.cc}` : null,
    h.date ? `Date: ${h.date}` : null,
    m.labels?.length ? `Labels: ${m.labels.join(", ")}` : null,
    "",
    (m.text ?? "").trim().slice(0, BODY_CAP),
  ].filter((l): l is string => l !== null);
  return { sourceRef: m.id, title: `Email: ${subject}`, text: lines.join("\n"), updatedAt: Number.isFinite(dateMs) ? dateMs : undefined };
}

export const gmailSource: KnowledgeSource = {
  id: "gmail",
  label: "Gmail (inbox + sent)",
  cheap: true,
  status: () => {
    const g = googleStatus();
    if (!g.configured) return { state: "needs_setup", detail: "Google client not configured" };
    if (!g.connected) return { state: "needs_setup", detail: "Google account not connected" };
    return { state: "ready", detail: g.email ?? undefined };
  },
  async ingest(ctx, since) {
    const days = getGmailDays();
    const after = since !== undefined ? gmailDate(since - 24 * 60 * 60_000) : null;
    const window = after ? `after:${after}` : `newer_than:${days}d`;
    const existing = new Set(ctx.existingRefs());
    for (const folder of ["in:inbox", "in:sent"]) {
      if (ctx.signal?.aborted) return;
      const list = await gmailSearch(`${folder} ${window}`, PER_FOLDER);
      for (const s of list) {
        if (ctx.signal?.aborted) return;
        if (existing.has(s.id)) continue;
        try {
          const m = await gmailRead(s.id);
          ctx.upsert(renderMessage(m));
          existing.add(s.id);
        } catch (e) {
          ctx.log("debug", `gmail read ${s.id} failed`, { error: (e as Error)?.message ?? String(e) });
        }
      }
    }
  },
};
