// trello connector — Trello REST API (https://api.trello.com/1) with an API key +
// member token (secrets `trello.key`, `trello.token`).
import { z } from "zod/v4";
import type { Connector, ConnectorRequirement, ToolContext } from "@jarvis/core";
import { apiRequest, credentialStatus, defineTool, errorResult, requireSecret, textResult, timedTest } from "../_util/comms-common";

const API = "https://api.trello.com/1";
const KEY_HINT = "Create a Power-Up at https://trello.com/power-ups/admin → API key tab → copy the API key into `trello.key`, then click 'Token' on that page to generate a member token for `trello.token`.";
const requirements: ConnectorRequirement[] = [
  { key: "trello.key", label: "Trello API key", kind: "secret", help: KEY_HINT },
  { key: "trello.token", label: "Trello member token", kind: "secret", help: "Generated from the API-key page (the 'Token' link); grants access to your boards." },
];

type Rec = Record<string, unknown>;
type Ctx = Pick<ToolContext, "getSecret" | "getSetting" | "signal">;

async function trello<T = unknown>(ctx: Ctx, method: string, path: string, query: Record<string, string | number | boolean | undefined> = {}, body?: unknown): Promise<T> {
  const key = requireSecret(ctx, "trello.key", KEY_HINT);
  const token = requireSecret(ctx, "trello.token", KEY_HINT);
  const r = await apiRequest<T>(API + path, { method, query: { ...query, key, token }, body, service: "Trello", signal: ctx.signal });
  return r.json as T;
}

export interface TrelloCard {
  id: string;
  name: string;
  desc: string;
  due: string | null;
  dueComplete: boolean;
  listId: string;
  labels: string[];
  url: string;
  closed: boolean;
}

export function shapeCard(c0: unknown): TrelloCard {
  const c = (c0 ?? {}) as Rec;
  return {
    id: String(c.id ?? ""),
    name: String(c.name ?? ""),
    desc: String(c.desc ?? ""),
    due: typeof c.due === "string" ? c.due : null,
    dueComplete: Boolean(c.dueComplete),
    listId: String(c.idList ?? ""),
    labels: Array.isArray(c.labels) ? (c.labels as Rec[]).map((l) => String(l.name || l.color || "")).filter(Boolean) : [],
    url: String(c.shortUrl ?? c.url ?? ""),
    closed: Boolean(c.closed),
  };
}

export function renderCards(cards: TrelloCard[], lists: Map<string, string> = new Map()): string {
  if (!cards.length) return "No cards.";
  return cards
    .map((c) => {
      const bits = [lists.get(c.listId) ? `in ${lists.get(c.listId)}` : null, c.due ? `due ${c.due.slice(0, 10)}${c.dueComplete ? " ✓" : ""}` : null, c.labels.length ? `[${c.labels.join(", ")}]` : null].filter(Boolean);
      return `• ${c.name} (id ${c.id})${bits.length ? ` — ${bits.join(", ")}` : ""}${c.desc ? `\n   ${c.desc.slice(0, 160).replace(/\s+/g, " ")}` : ""}`;
    })
    .join("\n");
}

/** Resolve a board by id, short link, URL or name (case-insensitive). */
async function resolveBoard(ctx: Ctx, ref: string): Promise<{ id: string; name: string }> {
  const s = ref.trim();
  const fromUrl = /trello\.com\/b\/([A-Za-z0-9]+)/.exec(s)?.[1];
  const candidate = fromUrl ?? s;
  if (/^[A-Za-z0-9]{8}$|^[0-9a-f]{24}$/.test(candidate)) {
    try {
      const b = await trello<Rec>(ctx, "GET", `/boards/${candidate}`, { fields: "id,name" });
      return { id: String(b.id), name: String(b.name) };
    } catch {
      /* fall through to name lookup */
    }
  }
  const boards = await trello<Rec[]>(ctx, "GET", "/members/me/boards", { fields: "id,name,closed", filter: "open" });
  const hit = boards.find((b) => String(b.name).toLowerCase() === s.toLowerCase()) ?? boards.find((b) => String(b.name).toLowerCase().includes(s.toLowerCase()));
  if (!hit) throw new Error(`No Trello board matches "${ref}". Boards: ${boards.map((b) => String(b.name)).join(", ") || "none"}.`);
  return { id: String(hit.id), name: String(hit.name) };
}

export const trelloConnector: Connector = {
  id: "trello",
  name: "Trello",
  category: "productivity",
  description: "Browse Trello boards, lists and cards, and create cards.",
  icon: "trello",
  requirements,
  guidance: "Boards can be referenced by name; lists and cards by id (from trello_lists / trello_cards). Creating a card needs a list id.",
  status: (ctx) => credentialStatus(ctx, requirements, "Key + token present."),
  tools: () => [
    defineTool({
      name: "trello_boards",
      description: "List the user's open Trello boards (name, id, URL).",
      inputSchema: z.object({ includeClosed: z.boolean().default(false).describe("Also list archived boards.") }),
      risk: "read",
      async run(ctx, input) {
        const boards = await trello<Rec[]>(ctx, "GET", "/members/me/boards", { fields: "id,name,closed,shortUrl,dateLastActivity", filter: input.includeClosed ? "all" : "open" });
        return textResult(boards.map((b) => `• ${String(b.name)} (id ${String(b.id)})${b.closed ? " [archived]" : ""} ${String(b.shortUrl ?? "")}`).join("\n") || "No boards.", `${boards.length} Trello boards`);
      },
    }),
    defineTool({
      name: "trello_lists",
      description: "List the lists (columns) on a Trello board with their ids and card counts. Board can be a name, id, short link or URL.",
      inputSchema: z.object({ board: z.string().min(1).describe("Board name, id, short link or URL.") }),
      risk: "read",
      async run(ctx, input) {
        const board = await resolveBoard(ctx, input.board);
        const lists = await trello<Rec[]>(ctx, "GET", `/boards/${board.id}/lists`, { filter: "open", fields: "id,name,pos" });
        const cards = await trello<Rec[]>(ctx, "GET", `/boards/${board.id}/cards`, { fields: "idList" });
        const counts = new Map<string, number>();
        for (const c of cards) counts.set(String(c.idList), (counts.get(String(c.idList)) ?? 0) + 1);
        return textResult(`Board "${board.name}" (${board.id}):\n` + lists.map((l) => `• ${String(l.name)} (list id ${String(l.id)}) — ${counts.get(String(l.id)) ?? 0} cards`).join("\n"), `${lists.length} lists on ${board.name}`);
      },
    }),
    defineTool({
      name: "trello_cards",
      description: "List open cards on a board or in one list, with name, id, list, due date, labels and a snippet of the description.",
      inputSchema: z.object({
        board: z.string().optional().describe("Board name/id/URL (all its cards)."),
        listId: z.string().optional().describe("A list id (only that list's cards). One of board or listId is required."),
        limit: z.number().int().min(1).max(300).default(60),
      }),
      risk: "read",
      async run(ctx, input) {
        if (!input.board && !input.listId) return errorResult("Give a board or a listId.");
        let lists = new Map<string, string>();
        let raw: Rec[];
        if (input.listId) {
          raw = await trello<Rec[]>(ctx, "GET", `/lists/${input.listId}/cards`, { fields: "id,name,desc,due,dueComplete,idList,labels,shortUrl,closed" });
          try {
            const l = await trello<Rec>(ctx, "GET", `/lists/${input.listId}`, { fields: "name" });
            lists.set(input.listId, String(l.name));
          } catch {
            /* name is cosmetic */
          }
        } else {
          const board = await resolveBoard(ctx, input.board!);
          const ls = await trello<Rec[]>(ctx, "GET", `/boards/${board.id}/lists`, { fields: "id,name" });
          lists = new Map(ls.map((l) => [String(l.id), String(l.name)]));
          raw = await trello<Rec[]>(ctx, "GET", `/boards/${board.id}/cards`, { fields: "id,name,desc,due,dueComplete,idList,labels,shortUrl,closed" });
        }
        const cards = raw.map(shapeCard).filter((c) => !c.closed).slice(0, input.limit);
        return textResult(renderCards(cards, lists), `${cards.length} Trello cards`);
      },
    }),
    defineTool({
      name: "trello_create_card",
      description: "Create a Trello card in a list (list id from trello_lists) with name, optional description, due date and position. Returns the card id and URL.",
      inputSchema: z.object({
        listId: z.string().min(1).describe("Target list id."),
        name: z.string().min(1).max(16_384).describe("Card title."),
        desc: z.string().max(16_384).optional().describe("Card description (markdown)."),
        due: z.string().optional().describe("Due date/time, ISO 8601 (e.g. 2026-10-05 or 2026-10-05T17:00:00Z)."),
        position: z.enum(["top", "bottom"]).default("bottom"),
      }),
      risk: "write",
      async run(ctx, input) {
        const c = shapeCard(await trello(ctx, "POST", "/cards", { idList: input.listId, name: input.name, desc: input.desc, due: input.due, pos: input.position }));
        return textResult(`Created card "${c.name}" (id ${c.id})\n${c.url}`, "Trello card created");
      },
    }),
    defineTool({
      name: "trello_move_card",
      description: "Move a Trello card to another list (and optionally mark its due date complete or archive it).",
      inputSchema: z.object({
        cardId: z.string().min(1),
        listId: z.string().optional().describe("Destination list id."),
        dueComplete: z.boolean().optional(),
        archive: z.boolean().optional().describe("true archives (closes) the card."),
      }),
      risk: "write",
      async run(ctx, input) {
        const q: Record<string, string | boolean | undefined> = { idList: input.listId, dueComplete: input.dueComplete, closed: input.archive };
        if (Object.values(q).every((v) => v === undefined)) return errorResult("Nothing to change.");
        const c = shapeCard(await trello(ctx, "PUT", `/cards/${input.cardId}`, q));
        return textResult(`Card "${c.name}" updated${input.listId ? ` → list ${input.listId}` : ""}${input.archive ? " (archived)" : ""}.`, "Trello card updated");
      },
    }),
  ],
  selfTest: (ctx) =>
    timedTest(async () => {
      const me = await trello<Rec>(ctx, "GET", "/members/me", { fields: "username,fullName,idBoards" });
      return `Authenticated as ${String(me.fullName ?? me.username)} with ${Array.isArray(me.idBoards) ? (me.idBoards as unknown[]).length : "?"} boards.`;
    }),
};
