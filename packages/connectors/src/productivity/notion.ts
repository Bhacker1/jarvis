// notion connector — Notion REST API (https://api.notion.com/v1) with an internal
// integration token (secret `notion.token`). Pages the integration has not been
// shared with are invisible: status() reminds the user to "Connect to" the
// integration from the page's ••• menu.
import { z } from "zod/v4";
import type { Connector, ConnectorRequirement, ToolContext } from "@jarvis/core";
import { apiRequest, bearer, credentialStatus, defineTool, errorResult, oneLine, requireSecret, textResult, timedTest } from "../_util/comms-common";

const API = "https://api.notion.com/v1";
const NOTION_VERSION = "2022-06-28";
const TOKEN_HINT = "Create an internal integration at https://www.notion.so/my-integrations, copy its secret into `notion.token`, then share each page/database with the integration (page ••• menu → Connections).";

const requirements: ConnectorRequirement[] = [
  { key: "notion.token", label: "Notion integration token", kind: "secret", help: TOKEN_HINT, placeholder: "ntn_… or secret_…" },
];

type Rec = Record<string, unknown>;

function headers(ctx: Pick<ToolContext, "getSecret" | "getSetting">): Record<string, string> {
  return bearer(requireSecret(ctx, "notion.token", TOKEN_HINT), { "Notion-Version": NOTION_VERSION });
}

async function notion<T = Rec>(ctx: Pick<ToolContext, "getSecret" | "getSetting" | "signal">, method: string, path: string, body?: unknown, query?: Record<string, string | number | undefined>): Promise<T> {
  const r = await apiRequest<T>(API + path, { method, headers: headers(ctx), body, query, service: "Notion", signal: ctx.signal });
  return r.json as T;
}

/** Accept a bare id, a dashed uuid or a Notion URL; return the 32-hex id with dashes. */
export function normalizeNotionId(input: string): string {
  const s = String(input ?? "").trim();
  const hex = s.replace(/-/g, "").match(/[0-9a-f]{32}(?![0-9a-f])/gi);
  const id = hex ? hex[hex.length - 1]! : null;
  if (!id) throw new Error(`"${s}" is not a Notion page/database id or URL.`);
  const h = id.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Flatten a Notion rich_text array into plain text with light markdown. */
export function richTextToMarkdown(rt: unknown): string {
  if (!Array.isArray(rt)) return "";
  return rt
    .map((t0) => {
      const t = (t0 ?? {}) as Rec;
      let s = String(t.plain_text ?? (t.text as Rec | undefined)?.content ?? "");
      const a = (t.annotations ?? {}) as Rec;
      if (a.code) s = `\`${s}\``;
      if (a.bold) s = `**${s}**`;
      if (a.italic) s = `*${s}*`;
      if (a.strikethrough) s = `~~${s}~~`;
      const href = typeof t.href === "string" ? t.href : null;
      if (href && s) s = `[${s}](${href})`;
      return s;
    })
    .join("");
}

/** Title of a page from its properties (the property with type "title"). */
export function pageTitle(page: Rec): string {
  const props = (page.properties ?? {}) as Record<string, Rec>;
  for (const p of Object.values(props)) if (p?.type === "title") return richTextToMarkdown(p.title) || "(untitled)";
  // Databases carry `title` at the top level.
  if (Array.isArray(page.title)) return richTextToMarkdown(page.title) || "(untitled)";
  return "(untitled)";
}

/** Blocks (one level, with pre-fetched children on `_children`) → markdown. */
export function blocksToMarkdown(blocks: Rec[], depth = 0): string {
  const out: string[] = [];
  let numbered = 0;
  const indent = "  ".repeat(depth);
  for (const b of blocks) {
    const type = String(b.type ?? "");
    const data = (b[type] ?? {}) as Rec;
    const text = richTextToMarkdown(data.rich_text);
    if (type !== "numbered_list_item") numbered = 0;
    let line: string | null;
    switch (type) {
      case "paragraph":
        line = text;
        break;
      case "heading_1":
        line = `# ${text}`;
        break;
      case "heading_2":
        line = `## ${text}`;
        break;
      case "heading_3":
        line = `### ${text}`;
        break;
      case "bulleted_list_item":
        line = `- ${text}`;
        break;
      case "numbered_list_item":
        numbered += 1;
        line = `${numbered}. ${text}`;
        break;
      case "to_do":
        line = `- [${data.checked ? "x" : " "}] ${text}`;
        break;
      case "toggle":
        line = `▸ ${text}`;
        break;
      case "quote":
        line = `> ${text}`;
        break;
      case "callout": {
        const icon = ((data.icon as Rec | undefined)?.emoji as string | undefined) ?? "";
        line = `> ${icon ? icon + " " : ""}${text}`;
        break;
      }
      case "code":
        line = `\`\`\`${String(data.language ?? "")}\n${text}\n\`\`\``;
        break;
      case "divider":
        line = "---";
        break;
      case "image":
      case "file":
      case "pdf":
      case "video": {
        const src = ((data.external as Rec | undefined)?.url ?? (data.file as Rec | undefined)?.url ?? "") as string;
        const cap = richTextToMarkdown(data.caption);
        line = `[${type}${cap ? `: ${cap}` : ""}]${src ? `(${src})` : ""}`;
        break;
      }
      case "bookmark":
      case "embed":
      case "link_preview":
        line = `[${type}](${String(data.url ?? "")})`;
        break;
      case "child_page":
        line = `📄 ${String(data.title ?? "")} (page ${String(b.id ?? "")})`;
        break;
      case "child_database":
        line = `🗄 ${String(data.title ?? "")} (database ${String(b.id ?? "")})`;
        break;
      case "table_row": {
        const cells = Array.isArray(data.cells) ? (data.cells as unknown[]).map(richTextToMarkdown) : [];
        line = `| ${cells.join(" | ")} |`;
        break;
      }
      case "table":
      case "column_list":
      case "column":
      case "synced_block":
        line = null; // container: children carry the content
        break;
      case "equation":
        line = `$${String(data.expression ?? "")}$`;
        break;
      default:
        line = text || `[${type}]`;
    }
    if (line !== null && line !== "") out.push(indent + line.split("\n").join(`\n${indent}`));
    else if (line === "" && type === "paragraph") out.push("");
    const children = b._children;
    if (Array.isArray(children) && children.length) out.push(blocksToMarkdown(children as Rec[], type === "table" || type === "column_list" || type === "column" ? depth : depth + 1));
  }
  const joined = out.join("\n").replace(/\n{3,}/g, "\n\n");
  return depth === 0 ? joined.trim() : joined.replace(/\s+$/, "");
}

/** Plain text (with light markdown) → Notion block objects. */
export function markdownToBlocks(md: string): Rec[] {
  const blocks: Rec[] = [];
  const rt = (s: string): Rec[] => chunkRichText(s);
  const lines = String(md ?? "").replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }
    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim() || "plain text";
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) buf.push(lines[i++]!);
      i++; // closing fence
      blocks.push({ object: "block", type: "code", code: { rich_text: rt(buf.join("\n")), language: lang } });
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = /^(#{1,3})\s+(.*)$/.exec(trimmed))) {
      const level = m[1]!.length;
      const key = `heading_${level}`;
      blocks.push({ object: "block", type: key, [key]: { rich_text: rt(m[2]!) } });
    } else if ((m = /^[-*]\s+\[( |x|X)\]\s+(.*)$/.exec(trimmed))) {
      blocks.push({ object: "block", type: "to_do", to_do: { rich_text: rt(m[2]!), checked: m[1]!.toLowerCase() === "x" } });
    } else if ((m = /^[-*•]\s+(.*)$/.exec(trimmed))) {
      blocks.push({ object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: rt(m[1]!) } });
    } else if ((m = /^\d+[.)]\s+(.*)$/.exec(trimmed))) {
      blocks.push({ object: "block", type: "numbered_list_item", numbered_list_item: { rich_text: rt(m[1]!) } });
    } else if ((m = /^>\s?(.*)$/.exec(trimmed))) {
      blocks.push({ object: "block", type: "quote", quote: { rich_text: rt(m[1]!) } });
    } else if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ object: "block", type: "divider", divider: {} });
    } else {
      // Paragraph: merge consecutive non-empty plain lines.
      const buf = [trimmed];
      while (i + 1 < lines.length && lines[i + 1]!.trim() && !/^(#{1,3}\s|[-*•]\s|\d+[.)]\s|>|```|-{3,}$)/.test(lines[i + 1]!.trim())) buf.push(lines[++i]!.trim());
      blocks.push({ object: "block", type: "paragraph", paragraph: { rich_text: rt(buf.join("\n")) } });
    }
    i++;
  }
  return blocks.slice(0, 100); // API limit per request
}

/** Notion caps a rich_text item at 2000 chars; split long text into several items. */
function chunkRichText(s: string): Rec[] {
  const out: Rec[] = [];
  for (let i = 0; i < s.length; i += 2000) out.push({ type: "text", text: { content: s.slice(i, i + 2000) } });
  return out.length ? out : [{ type: "text", text: { content: "" } }];
}

async function fetchChildren(ctx: Pick<ToolContext, "getSecret" | "getSetting" | "signal">, blockId: string, budget: { blocks: number }, depth: number): Promise<Rec[]> {
  const all: Rec[] = [];
  let cursor: string | undefined;
  do {
    const page = await notion<Rec>(ctx, "GET", `/blocks/${blockId}/children`, undefined, { page_size: 100, start_cursor: cursor });
    const results = (page.results ?? []) as Rec[];
    all.push(...results);
    budget.blocks -= results.length;
    cursor = page.has_more ? (page.next_cursor as string) : undefined;
  } while (cursor && budget.blocks > 0);
  if (depth < 3 && budget.blocks > 0) {
    for (const b of all) {
      if (b.has_children && b.type !== "child_page" && b.type !== "child_database") {
        try {
          b._children = await fetchChildren(ctx, String(b.id), budget, depth + 1);
        } catch {
          b._children = [];
        }
        if (budget.blocks <= 0) break;
      }
    }
  }
  return all;
}

function describeResult(r: Rec): string {
  const kind = String(r.object ?? "");
  const title = pageTitle(r);
  const edited = typeof r.last_edited_time === "string" ? r.last_edited_time.slice(0, 10) : "";
  return `${kind === "database" ? "[db] " : ""}${title} — id ${String(r.id ?? "")}${edited ? ` (edited ${edited})` : ""}${typeof r.url === "string" ? `\n   ${r.url}` : ""}`;
}

export const notionConnector: Connector = {
  id: "notion",
  name: "Notion",
  category: "productivity",
  description: "Search, read, create and append to Notion pages and databases shared with the JARVIS integration.",
  icon: "book-open",
  requirements,
  guidance:
    "Only pages explicitly shared with the integration are visible — if a search comes back empty, say so and tell the user to open the page's ••• menu → Connections → add the integration. Use notion_search to resolve names to ids before reading or writing. notion_get_page returns markdown; headings/lists/to-dos round-trip through notion_create_page and notion_append_blocks.",
  status: (ctx) => credentialStatus(ctx, requirements, "Token present. Pages must be shared with the integration to be visible."),
  tools: () => [
    defineTool({
      name: "notion_search",
      description: "Search Notion pages and databases by title (full-text over titles the integration can see). Returns title, id, type, last edited and URL. Use it to find the id for notion_get_page / notion_create_page.",
      inputSchema: z.object({
        query: z.string().max(200).default("").describe("Title words to search for. Empty returns the most recently edited items."),
        kind: z.enum(["all", "page", "database"]).default("all").describe("Restrict to pages or databases."),
        limit: z.number().int().min(1).max(50).default(15).describe("Max results (default 15)."),
      }),
      risk: "read",
      async run(ctx, input) {
        const body: Rec = { page_size: input.limit, sort: { direction: "descending", timestamp: "last_edited_time" } };
        if (input.query) body.query = input.query;
        if (input.kind !== "all") body.filter = { property: "object", value: input.kind };
        const res = await notion<Rec>(ctx, "POST", "/search", body);
        const results = (res.results ?? []) as Rec[];
        if (!results.length) return textResult(`No Notion ${input.kind === "all" ? "pages or databases" : input.kind + "s"} match "${input.query}". (Only content shared with the integration is searchable.)`);
        return textResult(results.map(describeResult).join("\n"), `${results.length} Notion result(s)`);
      },
    }),
    defineTool({
      name: "notion_get_page",
      description: "Read a Notion page: its title, properties and full body as markdown (nested blocks included, up to ~600 blocks). Accepts a page id or URL.",
      inputSchema: z.object({
        page: z.string().min(8).describe("Page id (dashed or 32-hex) or the page URL."),
        includeProperties: z.boolean().default(true).describe("Include database properties (status, dates, selects) above the body."),
      }),
      risk: "read",
      async run(ctx, input) {
        const id = normalizeNotionId(input.page);
        const page = await notion<Rec>(ctx, "GET", `/pages/${id}`);
        const title = pageTitle(page);
        const lines: string[] = [`# ${title}`, `id: ${id}${typeof page.url === "string" ? ` · ${page.url}` : ""}`];
        if (input.includeProperties) {
          const props = (page.properties ?? {}) as Record<string, Rec>;
          for (const [name, p] of Object.entries(props)) {
            if (p.type === "title") continue;
            const v = propertyToText(p);
            if (v) lines.push(`- ${name}: ${v}`);
          }
        }
        const blocks = await fetchChildren(ctx, id, { blocks: 600 }, 0);
        const md = blocksToMarkdown(blocks);
        lines.push("", md || "(empty page)");
        return textResult(lines.join("\n"), `Notion page "${title}" (${blocks.length} blocks)`);
      },
    }),
    defineTool({
      name: "notion_create_page",
      description: "Create a Notion page under a parent page or inside a database, with a title and markdown body (headings, bullets, numbered lists, to-dos, quotes, code fences). Returns the new page id and URL. Local-ish write (reversible by archiving in Notion).",
      inputSchema: z.object({
        parent: z.string().min(8).describe("Parent page or database id/URL. Find it with notion_search."),
        parentType: z.enum(["auto", "page", "database"]).default("auto").describe("auto looks the parent up; set explicitly to skip the lookup."),
        title: z.string().min(1).max(500).describe("Page title."),
        content: z.string().max(60_000).default("").describe("Body as markdown-ish text. Empty creates a blank page."),
        properties: z.record(z.string(), z.unknown()).optional().describe("Database-only: extra Notion property values keyed by property name, already in Notion API shape (e.g. {\"Status\": {\"status\": {\"name\": \"Todo\"}}})."),
      }),
      risk: "write",
      async run(ctx, input) {
        const parentId = normalizeNotionId(input.parent);
        let kind = input.parentType;
        let titleProp = "title";
        if (kind === "auto" || kind === "database") {
          try {
            const db = await notion<Rec>(ctx, "GET", `/databases/${parentId}`);
            kind = "database";
            const props = (db.properties ?? {}) as Record<string, Rec>;
            titleProp = Object.entries(props).find(([, p]) => p.type === "title")?.[0] ?? "Name";
          } catch (e) {
            if (kind === "database") throw e;
            kind = "page";
          }
        }
        const body: Rec = {
          parent: kind === "database" ? { database_id: parentId } : { page_id: parentId },
          properties: { ...(input.properties ?? {}), [titleProp]: { title: [{ type: "text", text: { content: input.title.slice(0, 2000) } }] } },
        };
        const children = markdownToBlocks(input.content);
        if (children.length) body.children = children;
        const page = await notion<Rec>(ctx, "POST", "/pages", body);
        ctx.log("info", "notion_create_page", { parent: kind, blocks: children.length });
        return textResult(`Created Notion page "${input.title}" in ${kind} ${parentId}.\nid: ${String(page.id)}\nurl: ${String(page.url ?? "")}${children.length ? `\n${children.length} block(s) written.` : ""}`, `Notion page created: ${input.title}`);
      },
    }),
    defineTool({
      name: "notion_append_blocks",
      description: "Append markdown-ish content to the end of an existing Notion page (or block). Up to 100 blocks per call. Returns how many blocks were added.",
      inputSchema: z.object({
        page: z.string().min(8).describe("Target page/block id or URL."),
        content: z.string().min(1).max(60_000).describe("Content to append (markdown-ish: headings, bullets, to-dos, quotes, code fences, paragraphs)."),
      }),
      risk: "write",
      async run(ctx, input) {
        const id = normalizeNotionId(input.page);
        const children = markdownToBlocks(input.content);
        if (!children.length) return errorResult("Nothing to append: the content produced no blocks.");
        const res = await notion<Rec>(ctx, "PATCH", `/blocks/${id}/children`, { children });
        const added = Array.isArray(res.results) ? (res.results as unknown[]).length : children.length;
        return textResult(`Appended ${added} block(s) to ${id}.`, `Notion: +${added} blocks`);
      },
    }),
    defineTool({
      name: "notion_query_database",
      description: "List rows of a Notion database (optionally filtered with a Notion filter object). Returns each row's title, id and property values.",
      inputSchema: z.object({
        database: z.string().min(8).describe("Database id or URL."),
        filter: z.record(z.string(), z.unknown()).optional().describe("Notion API filter object (e.g. {\"property\":\"Status\",\"status\":{\"equals\":\"Todo\"}})."),
        limit: z.number().int().min(1).max(100).default(25).describe("Max rows."),
      }),
      risk: "read",
      async run(ctx, input) {
        const id = normalizeNotionId(input.database);
        const body: Rec = { page_size: input.limit };
        if (input.filter) body.filter = input.filter;
        const res = await notion<Rec>(ctx, "POST", `/databases/${id}/query`, body);
        const rows = (res.results ?? []) as Rec[];
        if (!rows.length) return textResult("The database query returned no rows.");
        const out = rows.map((r) => {
          const props = (r.properties ?? {}) as Record<string, Rec>;
          const vals = Object.entries(props)
            .filter(([, p]) => p.type !== "title")
            .map(([k, p]) => [k, propertyToText(p)] as const)
            .filter(([, v]) => v)
            .map(([k, v]) => `${k}=${v}`)
            .join("; ");
          return `• ${pageTitle(r)} (${String(r.id)})${vals ? ` — ${vals}` : ""}`;
        });
        return textResult(out.join("\n") + (res.has_more ? "\n(more rows available)" : ""), `${rows.length} Notion row(s)`);
      },
    }),
  ],
  selfTest: (ctx) =>
    timedTest(async () => {
      const me = await notion<Rec>(ctx, "GET", "/users/me");
      const search = await notion<Rec>(ctx, "POST", "/search", { page_size: 1 });
      const n = Array.isArray(search.results) ? (search.results as unknown[]).length : 0;
      return `Authenticated as "${String(me.name ?? me.id)}"; ${n ? "at least one page is shared with the integration." : "no pages are shared with the integration yet (share one via ••• → Connections)."}`;
    }),
};

/** Render a database property value as a short string (pure). */
export function propertyToText(p: Rec): string {
  const type = String(p?.type ?? "");
  const v = p[type];
  switch (type) {
    case "rich_text":
    case "title":
      return richTextToMarkdown(v);
    case "number":
      return v === null || v === undefined ? "" : String(v);
    case "select":
    case "status":
      return ((v as Rec | null)?.name as string) ?? "";
    case "multi_select":
      return Array.isArray(v) ? (v as Rec[]).map((o) => String(o.name)).join(", ") : "";
    case "date": {
      const d = v as Rec | null;
      return d ? `${String(d.start ?? "")}${d.end ? ` → ${String(d.end)}` : ""}` : "";
    }
    case "checkbox":
      return v ? "✓" : "✗";
    case "url":
    case "email":
    case "phone_number":
      return typeof v === "string" ? v : "";
    case "people":
      return Array.isArray(v) ? (v as Rec[]).map((o) => String(o.name ?? o.id)).join(", ") : "";
    case "relation":
      return Array.isArray(v) ? `${(v as unknown[]).length} linked` : "";
    case "formula":
    case "rollup": {
      const f = v as Rec | null;
      if (!f) return "";
      const t = String(f.type ?? "");
      return oneLine(t === "date" ? (f.date as Rec | null)?.start : f[t], 80);
    }
    case "created_time":
    case "last_edited_time":
      return typeof v === "string" ? v.slice(0, 16).replace("T", " ") : "";
    case "files":
      return Array.isArray(v) ? (v as Rec[]).map((f) => String(f.name ?? "file")).join(", ") : "";
    default:
      return oneLine(v, 80);
  }
}

