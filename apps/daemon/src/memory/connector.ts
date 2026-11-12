// The `memory` host connector (MK2-SPEC §6/§10 "Meta"): remember / recall /
// forget / list_memories / update_profile_note. DB-backed, so it is always
// ready; `forget` archives rather than deletes so nothing is lost by accident.
import { z } from "zod/v4";
import type { Actor, Connector, ConnectorContext, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { MEMORY_KINDS, type Memory, type MemoryKind, type MemorySource } from "@jarvis/shared";
import * as mk2 from "../db/repo-mk2";
import { isFtsAvailable } from "../db/client";
import { normaliseSubjectKey } from "./extract";
import { appendProfileNote, bumpNewSinceProfile } from "./settings";
import { regenerateProfileExplicit } from "./profile";

const KIND_TUPLE = MEMORY_KINDS as [MemoryKind, ...MemoryKind[]];
const kindSchema = z.enum(KIND_TUPLE);

function defineTool<I>(tool: Tool<I>): Tool {
  return tool as Tool;
}

function textResult(text: string, summary?: string): ToolResult {
  return { content: [{ type: "text", text }], summary };
}

function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true, summary: message.slice(0, 120) };
}

export function formatMemoryLine(m: Memory): string {
  const flags = [m.pinned ? "pinned" : null, m.archived ? "archived" : null, `conf ${m.confidence.toFixed(2)}`].filter(Boolean).join(", ");
  return `• [${m.kind}] ${m.subject} — ${m.content} (id ${m.id.slice(0, 8)}; ${flags})`;
}

/** Source attribution for memories written through the tool, from the acting party. */
export function sourceForActor(actor: Actor | undefined): { source: MemorySource; sourceRef: string | null } {
  switch (actor?.kind) {
    case "agent":
      return { source: "conversation", sourceRef: actor.conversationId };
    case "pulse":
      return { source: "system", sourceRef: `pulse:${actor.pulseId}` };
    case "protocol":
      return { source: "system", sourceRef: `protocol:${actor.protocolId}` };
    case "user":
      return { source: "user", sourceRef: actor.via };
    default:
      return { source: "system", sourceRef: null };
  }
}

/** Resolves a memory by full id, unambiguous id prefix, or exact subject. */
export function resolveMemoryRef(ref: { id?: string; subject?: string }): Memory[] {
  if (ref.id) {
    const direct = mk2.getMemory(ref.id);
    if (direct) return [direct];
    if (ref.id.length >= 6) {
      const candidates = mk2.listMemories({ limit: 1000, includeArchived: true }).filter((m) => m.id.startsWith(ref.id!));
      if (candidates.length === 1) return candidates;
    }
    return [];
  }
  if (ref.subject) {
    const key = normaliseSubjectKey(ref.subject);
    const exact = mk2.listMemories({ limit: 1000 }).filter((m) => normaliseSubjectKey(m.subject) === key);
    if (exact.length) return exact;
    const hits = mk2.searchMemories(ref.subject, { limit: 3 });
    if (hits.length && normaliseSubjectKey(hits[0]!.memory.subject).includes(key)) return [hits[0]!.memory];
  }
  return [];
}

export const MEMORY_GUIDANCE = `Memory keeps durable facts about the user across conversations; the profile and relevant memories are already in your context each turn, so call recall only when you need something specific that is not there.
Use remember when the user states a durable fact, preference, person, project detail, dated event or routine, or asks you to remember something — one call per fact, with a short stable subject (reuse an existing subject to update it). Do not store transient requests, your own statements, or secrets. Use forget when the user says something is wrong or should be dropped; it archives rather than deletes. Use update_profile_note for standing instructions about how to treat the user ("prefers brevity in the morning") — it feeds the next profile regeneration. Confirm memory writes in one short line.`;

export const memoryConnector: Connector = {
  id: "memory",
  name: "Memory",
  category: "meta",
  description: "JARVIS's structured long-term memory: facts, preferences, people, projects, events and routines, plus the generated user profile.",
  icon: "brain",
  requirements: [],
  guidance: MEMORY_GUIDANCE,
  status: () => ({ state: "ready", detail: isFtsAvailable() ? "FTS5 search" : "LIKE search (FTS5 unavailable)" }),
  tools: (_ctx: ConnectorContext) => [
    defineTool({
      name: "remember",
      description:
        "Store a durable fact about the user or their world. Inserts a new memory, or merges into an existing one with the same subject / near-identical content. Returns the stored memory.",
      inputSchema: z.object({
        kind: kindSchema.describe("fact | preference | person | project | event | routine"),
        subject: z.string().min(1).max(200).describe("Short stable handle, 2-6 words, e.g. 'Mac RAM', 'Fox Golf rebuild'."),
        content: z.string().min(1).max(4000).describe("One or two self-contained sentences in third person."),
        confidence: z.number().min(0).max(1).optional().describe("0..1; default 0.9 when the user stated it plainly."),
      }),
      risk: "write",
      async run(ctx: ToolContext, input) {
        const attribution = sourceForActor(ctx.actor);
        const r = mk2.rememberMemory(
          { kind: input.kind, subject: input.subject, content: input.content, confidence: input.confidence ?? 0.9, ...attribution },
          { threshold: 0.6 },
        );
        if (r.created) bumpNewSinceProfile(1);
        const verb = r.created ? "Remembered" : "Updated existing memory";
        return {
          content: [{ type: "json", value: { created: r.created, memory: r.memory } }],
          summary: `${verb}: ${r.memory.subject}`,
        };
      },
    }),
    defineTool({
      name: "recall",
      description: "Search long-term memory (full-text) for facts relevant to a query. Returns the best matches with ids, kinds and confidence.",
      inputSchema: z.object({
        query: z.string().min(1).max(500).describe("What you are looking for, in natural language or keywords."),
        kinds: z.array(kindSchema).optional().describe("Restrict to these kinds."),
        limit: z.number().int().min(1).max(50).optional().describe("Default 8."),
      }),
      risk: "read",
      async run(_ctx, input) {
        const hits = mk2.searchMemories(input.query, { limit: input.limit ?? 8, kinds: input.kinds });
        if (hits.length === 0) return textResult("No memories match that query.", "recall: 0 hits");
        mk2.touchMemoriesUsed(hits.map((h) => h.memory.id));
        const lines = hits.map((h) => formatMemoryLine(h.memory));
        return textResult(lines.join("\n"), `recall: ${hits.length} hit(s)`);
      },
    }),
    defineTool({
      name: "forget",
      description: "Archive a memory by id (or id prefix) or by exact subject so it is no longer used. Archived memories can be restored from the Memory page; nothing is deleted.",
      inputSchema: z
        .object({
          id: z.string().min(6).max(64).optional().describe("Memory id or unambiguous prefix (≥6 chars)."),
          subject: z.string().min(1).max(200).optional().describe("Exact subject; archives every active memory with that subject."),
        })
        .refine((v) => !!v.id || !!v.subject, { message: "id or subject is required" }),
      risk: "write",
      async run(_ctx, input) {
        const targets = resolveMemoryRef(input).filter((m) => !m.archived);
        if (targets.length === 0) return errorResult(`No active memory matches ${input.id ? `id ${input.id}` : `subject "${input.subject}"`}.`);
        const archived = targets.map((m) => mk2.archiveMemory(m.id, true)).filter((m): m is Memory => !!m);
        return {
          content: [{ type: "json", value: { archived: archived.map((m) => ({ id: m.id, subject: m.subject })) } }],
          summary: `Archived ${archived.length} memor${archived.length === 1 ? "y" : "ies"}: ${archived.map((m) => m.subject).join(", ")}`,
        };
      },
    }),
    defineTool({
      name: "list_memories",
      description: "List stored memories, pinned first then most recently updated. Optionally filter by kind.",
      inputSchema: z.object({
        kind: kindSchema.optional(),
        limit: z.number().int().min(1).max(200).optional().describe("Default 25."),
      }),
      risk: "read",
      async run(_ctx, input) {
        const rows = mk2.listMemories({ kind: input.kind, limit: input.limit ?? 25 });
        const total = mk2.countMemories();
        if (rows.length === 0) return textResult(input.kind ? `No ${input.kind} memories stored.` : "No memories stored yet.", "list_memories: 0");
        const header = `${rows.length} of ${total} active memor${total === 1 ? "y" : "ies"}${input.kind ? ` (kind: ${input.kind})` : ""}:`;
        return textResult([header, ...rows.map(formatMemoryLine)].join("\n"), `list_memories: ${rows.length}`);
      },
    }),
    defineTool({
      name: "update_profile_note",
      description:
        "Append a standing note about the user to the profile notes (e.g. how to address them, standing instructions). The profile is refreshed right away to include it.",
      inputSchema: z.object({
        note: z.string().min(1).max(500).describe("One sentence, third person."),
      }),
      risk: "write",
      async run(_ctx, input) {
        const notes = appendProfileNote(input.note);
        bumpNewSinceProfile(1);
        const count = notes.split("\n").filter((l) => l.trim()).length;
        // An explicit owner instruction is one of the two triggers that bypass the 24 h
        // profile throttle (the other is POST /profile/regenerate). Background: never blocks.
        void regenerateProfileExplicit("profile note");
        return textResult(`Noted. ${count} profile note(s) on file; the profile is being refreshed to include it.`, "profile note added");
      },
    }),
  ],
  async selfTest() {
    const t0 = Date.now();
    try {
      const total = mk2.countMemories({ includeArchived: true });
      const hits = mk2.searchMemories("self test probe", { limit: 1 });
      return {
        ok: true,
        detail: `${total} memor${total === 1 ? "y" : "ies"} stored; ${isFtsAvailable() ? "FTS5" : "LIKE"} search answered (${hits.length} hit).`,
        durationMs: Date.now() - t0,
      };
    } catch (e) {
      return { ok: false, detail: `memory store error: ${(e as Error)?.message ?? String(e)}`, durationMs: Date.now() - t0 };
    }
  },
};
