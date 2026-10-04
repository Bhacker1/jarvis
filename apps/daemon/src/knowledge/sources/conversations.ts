// JARVIS's own conversations, one document per conversation per local day
// (user + assistant text only; the pulse heartbeat conversation is excluded).
import { PULSE_CONVERSATION_ID } from "@jarvis/shared";
import * as mk2 from "../../db/repo-mk2";
import { getTimezone } from "../../memory/settings";
import { localParts } from "../../memory/index";
import type { IngestDoc, KnowledgeSource } from "../types";

/** Days of history on a full pass. */
export const CONVERSATION_DAYS = 120;
/** Per-day transcript cap before the chunker (keeps one chatty day from flooding). */
export const DAY_TEXT_CAP = 60_000;

export function buildDailyDocs(messages: { conversationId: string; role: string; text: string; createdAt: number }[], titles: Map<string, string | null>, tz: string): IngestDoc[] {
  const byKey = new Map<string, { conversationId: string; date: string; lines: string[]; last: number }>();
  for (const m of messages) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = (m.text ?? "").trim();
    if (!text) continue;
    const { date } = localParts(m.createdAt, tz);
    const key = `${m.conversationId}:${date}`;
    const entry = byKey.get(key) ?? { conversationId: m.conversationId, date, lines: [], last: 0 };
    entry.lines.push(`${m.role === "user" ? "User" : "JARVIS"}: ${text.replace(/\s+/g, " ").slice(0, 4000)}`);
    entry.last = Math.max(entry.last, m.createdAt);
    byKey.set(key, entry);
  }
  const out: IngestDoc[] = [];
  for (const [key, e] of byKey) {
    let text = e.lines.join("\n\n");
    if (text.length > DAY_TEXT_CAP) text = `…${text.slice(text.length - DAY_TEXT_CAP + 1)}`;
    const title = `Conversation ${titles.get(e.conversationId) ?? e.conversationId} — ${e.date}`;
    out.push({ sourceRef: key, title, text, updatedAt: e.last });
  }
  return out;
}

export const conversationsSource: KnowledgeSource = {
  id: "conversations",
  label: "Conversations",
  cheap: true,
  status: () => ({ state: "ready" }),
  async ingest(ctx, since) {
    const tz = getTimezone();
    const now = Date.now();
    // Incremental: re-render every day that received a message after `since`
    // (go back to local midnight so a day doc is always complete).
    const from = since !== undefined ? since - 36 * 60 * 60_000 : now - CONVERSATION_DAYS * 24 * 60 * 60_000;
    const msgs = mk2.listMessagesBetween({ since: from, excludeConversationIds: [PULSE_CONVERSATION_ID], limit: 10_000 });
    const titles = new Map<string, string | null>();
    for (const c of mk2.listConversations(500)) titles.set(c.id, c.title);
    const docs = buildDailyDocs(msgs, titles, tz);
    for (const d of docs) {
      if (ctx.signal?.aborted) return;
      if (since !== undefined && (d.updatedAt ?? 0) <= since) continue;
      ctx.upsert(d);
    }
  },
};
