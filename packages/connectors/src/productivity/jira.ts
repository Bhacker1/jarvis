// jira connector — Jira Cloud REST API v3 with basic auth (Atlassian account email +
// API token). Settings: `jira.baseUrl` (https://<site>.atlassian.net); secrets:
// `jira.email`, `jira.apiToken`. Descriptions/comments use ADF; we convert both ways.
import { z } from "zod/v4";
import type { Connector, ConnectorRequirement, ToolContext } from "@jarvis/core";
import { ApiError, apiRequest, basicAuth, credentialStatus, defineTool, errorResult, requireSecret, requireSetting, textResult, timedTest } from "../_util/comms-common";

const TOKEN_HINT = "Create an API token at https://id.atlassian.com/manage-profile/security/api-tokens and paste it into `jira.apiToken`; `jira.email` is the Atlassian account email; `jira.baseUrl` is your site, e.g. https://acme.atlassian.net.";
const requirements: ConnectorRequirement[] = [
  { key: "jira.baseUrl", label: "Jira site URL", kind: "setting", help: "e.g. https://acme.atlassian.net", placeholder: "https://acme.atlassian.net" },
  { key: "jira.email", label: "Atlassian account email", kind: "secret", help: "The email you log into Jira with." },
  { key: "jira.apiToken", label: "Atlassian API token", kind: "secret", help: TOKEN_HINT },
];

type Rec = Record<string, unknown>;
type Ctx = Pick<ToolContext, "getSecret" | "getSetting" | "signal">;

function baseUrl(ctx: Ctx): string {
  const raw = requireSetting(ctx, "jira.baseUrl", TOKEN_HINT).replace(/\/+$/, "");
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
}

async function jira<T = Rec>(ctx: Ctx, method: string, path: string, body?: unknown, query?: Record<string, string | number | undefined>): Promise<T> {
  const email = requireSecret(ctx, "jira.email", TOKEN_HINT);
  const token = requireSecret(ctx, "jira.apiToken", TOKEN_HINT);
  const r = await apiRequest<T>(baseUrl(ctx) + path, { method, headers: basicAuth(email, token), body, query, service: "Jira", signal: ctx.signal });
  return r.json as T;
}

/** Atlassian Document Format → plain text (pure, best-effort). */
export function adfToText(node: unknown, depth = 0): string {
  if (!node || typeof node !== "object") return "";
  const n = node as Rec;
  const type = String(n.type ?? "");
  const kids = Array.isArray(n.content) ? (n.content as unknown[]) : [];
  const inner = () => kids.map((k) => adfToText(k, depth + 1)).join("");
  switch (type) {
    case "text": {
      let t = String(n.text ?? "");
      const marks = Array.isArray(n.marks) ? (n.marks as Rec[]) : [];
      for (const m of marks) {
        if (m.type === "strong") t = `**${t}**`;
        else if (m.type === "em") t = `*${t}*`;
        else if (m.type === "code") t = `\`${t}\``;
        else if (m.type === "link") t = `[${t}](${String((m.attrs as Rec | undefined)?.href ?? "")})`;
      }
      return t;
    }
    case "hardBreak":
      return "\n";
    case "mention":
      return `@${String((n.attrs as Rec | undefined)?.text ?? (n.attrs as Rec | undefined)?.id ?? "")}`.replace("@@", "@");
    case "emoji":
      return String((n.attrs as Rec | undefined)?.text ?? (n.attrs as Rec | undefined)?.shortName ?? "");
    case "inlineCard":
      return String((n.attrs as Rec | undefined)?.url ?? "");
    case "paragraph":
      return inner() + "\n";
    case "heading":
      return `${"#".repeat(Number((n.attrs as Rec | undefined)?.level ?? 1))} ${inner()}\n`;
    case "bulletList":
      return kids.map((li) => `- ${adfToText(li, depth + 1).trim().replace(/\n/g, "\n  ")}`).join("\n") + "\n";
    case "orderedList":
      return kids.map((li, i) => `${i + 1}. ${adfToText(li, depth + 1).trim().replace(/\n/g, "\n   ")}`).join("\n") + "\n";
    case "listItem":
      return inner();
    case "codeBlock":
      return `\`\`\`${String((n.attrs as Rec | undefined)?.language ?? "")}\n${inner()}\n\`\`\`\n`;
    case "blockquote":
      return inner().trim().split("\n").map((l) => `> ${l}`).join("\n") + "\n";
    case "rule":
      return "---\n";
    case "panel":
      return `[${String((n.attrs as Rec | undefined)?.panelType ?? "panel")}] ${inner()}`;
    case "table":
      return kids.map((row) => adfToText(row, depth + 1)).join("") + "\n";
    case "tableRow":
      return `| ${kids.map((c) => adfToText(c, depth + 1).trim().replace(/\n/g, " ")).join(" | ")} |\n`;
    case "tableHeader":
    case "tableCell":
      return inner();
    case "mediaSingle":
    case "mediaGroup":
    case "media":
      return "[attachment]";
    case "doc":
    default:
      return inner();
  }
}

/** Plain text/markdown-ish → minimal ADF (paragraphs, headings, bullets, code fences). */
export function textToAdf(text: string): Rec {
  const content: Rec[] = [];
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  const para = (t: string): Rec => ({ type: "paragraph", content: t ? [{ type: "text", text: t }] : [] });
  while (i < lines.length) {
    const line = lines[i]!;
    const t = line.trim();
    if (!t) {
      i++;
      continue;
    }
    if (t.startsWith("```")) {
      const lang = t.slice(3).trim();
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) buf.push(lines[i++]!);
      i++;
      content.push({ type: "codeBlock", attrs: lang ? { language: lang } : {}, content: [{ type: "text", text: buf.join("\n") || " " }] });
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(t);
    if (h) {
      content.push({ type: "heading", attrs: { level: h[1]!.length }, content: [{ type: "text", text: h[2]! }] });
      i++;
      continue;
    }
    if (/^[-*•]\s+/.test(t)) {
      const items: Rec[] = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i]!.trim())) items.push({ type: "listItem", content: [para(lines[i++]!.trim().replace(/^[-*•]\s+/, ""))] });
      content.push({ type: "bulletList", content: items });
      continue;
    }
    if (/^\d+[.)]\s+/.test(t)) {
      const items: Rec[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i]!.trim())) items.push({ type: "listItem", content: [para(lines[i++]!.trim().replace(/^\d+[.)]\s+/, ""))] });
      content.push({ type: "orderedList", content: items });
      continue;
    }
    const buf = [t];
    while (i + 1 < lines.length && lines[i + 1]!.trim() && !/^(#{1,6}\s|[-*•]\s|\d+[.)]\s|```)/.test(lines[i + 1]!.trim())) buf.push(lines[++i]!.trim());
    content.push(para(buf.join(" ")));
    i++;
  }
  return { type: "doc", version: 1, content: content.length ? content : [para("")] };
}

export interface JiraIssueSummary {
  key: string;
  summary: string;
  status: string;
  type: string;
  priority: string | null;
  assignee: string | null;
  reporter: string | null;
  project: string;
  updated: string;
  due: string | null;
  labels: string[];
  url: string;
}

export function shapeIssue(i0: unknown, site: string): JiraIssueSummary {
  const i = (i0 ?? {}) as Rec;
  const f = (i.fields ?? {}) as Rec;
  const name = (v: unknown) => ((v as Rec | null | undefined)?.displayName as string | undefined) ?? ((v as Rec | null | undefined)?.name as string | undefined) ?? null;
  return {
    key: String(i.key ?? ""),
    summary: String(f.summary ?? ""),
    status: name(f.status) ?? "",
    type: name(f.issuetype) ?? "",
    priority: name(f.priority),
    assignee: name(f.assignee),
    reporter: name(f.reporter),
    project: ((f.project as Rec | undefined)?.key as string | undefined) ?? "",
    updated: typeof f.updated === "string" ? f.updated.slice(0, 10) : "",
    due: typeof f.duedate === "string" ? f.duedate : null,
    labels: Array.isArray(f.labels) ? (f.labels as unknown[]).map(String) : [],
    url: `${site}/browse/${String(i.key ?? "")}`,
  };
}

export function renderIssues(list: JiraIssueSummary[]): string {
  if (!list.length) return "No issues.";
  return list.map((i) => `${i.key} [${i.type}] ${i.summary} — ${i.status}${i.priority ? `, ${i.priority}` : ""}${i.assignee ? `, @${i.assignee}` : ", unassigned"}${i.due ? `, due ${i.due}` : ""}\n   ${i.url}`).join("\n");
}

const FIELDS = "summary,status,issuetype,priority,assignee,reporter,project,updated,duedate,labels";

/** Search with the new /search/jql endpoint, falling back to the legacy /search. */
async function searchJql(ctx: Ctx, jql: string, max: number, fields = FIELDS): Promise<Rec[]> {
  try {
    const r = await jira<Rec>(ctx, "POST", "/rest/api/3/search/jql", { jql, maxResults: max, fields: fields.split(",") });
    return (r.issues ?? []) as Rec[];
  } catch (e) {
    if (e instanceof ApiError && (e.status === 404 || e.status === 410 || e.status === 405)) {
      const r = await jira<Rec>(ctx, "GET", "/rest/api/3/search", undefined, { jql, maxResults: max, fields });
      return (r.issues ?? []) as Rec[];
    }
    throw e;
  }
}

export const jiraConnector: Connector = {
  id: "jira",
  name: "Jira",
  category: "productivity",
  description: "Search Jira Cloud issues with JQL, read issue details, create issues and add comments.",
  icon: "kanban",
  requirements,
  guidance: "Use JQL for anything beyond a single key, e.g. 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC'. Issue types and projects are site-specific: jira_projects lists them. Adding a comment notifies watchers, so it is a send-level action.",
  status: (ctx) => credentialStatus(ctx, requirements, "Site URL, email and API token present."),
  tools: () => [
    defineTool({
      name: "jira_search",
      description: "Search Jira issues with a JQL query (default: the user's open issues). Returns key, type, summary, status, priority, assignee, due and URL.",
      inputSchema: z.object({
        jql: z.string().max(2000).default("assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC").describe("JQL query."),
        limit: z.number().int().min(1).max(100).default(25),
      }),
      risk: "read",
      async run(ctx, input) {
        const site = baseUrl(ctx);
        const issues = (await searchJql(ctx, input.jql, input.limit)).map((i) => shapeIssue(i, site));
        return textResult(issues.length ? renderIssues(issues) : `No Jira issues match: ${input.jql}`, `${issues.length} Jira issue(s)`);
      },
    }),
    defineTool({
      name: "jira_get_issue",
      description: "Read one Jira issue by key: fields, description (as text) and the latest comments.",
      inputSchema: z.object({
        key: z.string().regex(/^[A-Za-z][A-Za-z0-9_]+-\d+$/).describe("Issue key, e.g. PROJ-123."),
        comments: z.number().int().min(0).max(50).default(10).describe("How many of the latest comments to include."),
      }),
      risk: "read",
      async run(ctx, input) {
        const site = baseUrl(ctx);
        const key = input.key.toUpperCase();
        const raw = await jira<Rec>(ctx, "GET", `/rest/api/3/issue/${key}`, undefined, { fields: `${FIELDS},description,created,comment,parent,subtasks` });
        const i = shapeIssue(raw, site);
        const f = (raw.fields ?? {}) as Rec;
        const lines = [renderIssues([i]), `Reporter: ${i.reporter ?? "?"} · Project: ${i.project} · Updated: ${i.updated}${i.labels.length ? ` · Labels: ${i.labels.join(", ")}` : ""}`];
        const parent = f.parent as Rec | undefined;
        if (parent) lines.push(`Parent: ${String(parent.key)} ${String(((parent.fields as Rec | undefined)?.summary as string) ?? "")}`);
        const subs = Array.isArray(f.subtasks) ? (f.subtasks as Rec[]) : [];
        if (subs.length) lines.push(`Subtasks: ${subs.map((s) => `${String(s.key)} (${String(((s.fields as Rec | undefined)?.status as Rec | undefined)?.name ?? "")})`).join(", ")}`);
        const desc = adfToText(f.description).trim();
        lines.push("", desc ? `Description:\n${desc.slice(0, 8000)}` : "(no description)");
        const comments = (((f.comment as Rec | undefined)?.comments ?? []) as Rec[]).slice(-input.comments);
        if (comments.length) {
          lines.push("", `Latest ${comments.length} comment(s):`);
          for (const c of comments) lines.push(`— ${String(((c.author as Rec | undefined)?.displayName as string) ?? "?")} (${String(c.created ?? "").slice(0, 16).replace("T", " ")}): ${adfToText(c.body).trim().slice(0, 1500)}`);
        }
        return textResult(lines.join("\n"), `${i.key}: ${i.summary}`);
      },
    }),
    defineTool({
      name: "jira_projects",
      description: "List Jira projects (key, name) and the issue types available in each — needed before jira_create_issue.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(100).default(50) }),
      risk: "read",
      async run(ctx, input) {
        const r = await jira<Rec>(ctx, "GET", "/rest/api/3/project/search", undefined, { maxResults: input.limit, expand: "issueTypes" });
        const values = (r.values ?? []) as Rec[];
        return textResult(values.map((p) => `${String(p.key)} — ${String(p.name)}: ${(Array.isArray(p.issueTypes) ? (p.issueTypes as Rec[]) : []).map((t) => String(t.name)).join(", ") || "(types not expanded)"}`).join("\n") || "No projects visible.", `${values.length} Jira project(s)`);
      },
    }),
    defineTool({
      name: "jira_create_issue",
      description: "Create a Jira issue in a project with summary, issue type (e.g. Task, Bug, Story), optional description (text/markdown → ADF), priority name, labels, assignee (me) and due date. Returns the new key and URL.",
      inputSchema: z.object({
        project: z.string().min(1).describe("Project key, e.g. PROJ."),
        summary: z.string().min(1).max(255),
        issueType: z.string().default("Task").describe("Issue type name as shown in Jira (Task, Bug, Story, Epic…)."),
        description: z.string().max(30_000).optional(),
        priority: z.string().optional().describe("Priority name (Highest, High, Medium, Low, Lowest) if the project uses priorities."),
        labels: z.array(z.string().regex(/^\S+$/)).max(10).optional().describe("Labels (no spaces)."),
        assignToMe: z.boolean().default(false),
        dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        parentKey: z.string().optional().describe("Parent issue key for sub-tasks / epic children."),
      }),
      risk: "write",
      async run(ctx, input) {
        const fields: Rec = { project: { key: input.project.toUpperCase() }, summary: input.summary, issuetype: { name: input.issueType } };
        if (input.description) fields.description = textToAdf(input.description);
        if (input.priority) fields.priority = { name: input.priority };
        if (input.labels?.length) fields.labels = input.labels;
        if (input.dueDate) fields.duedate = input.dueDate;
        if (input.parentKey) fields.parent = { key: input.parentKey.toUpperCase() };
        if (input.assignToMe) {
          const me = await jira<Rec>(ctx, "GET", "/rest/api/3/myself");
          fields.assignee = { accountId: me.accountId };
        }
        const r = await jira<Rec>(ctx, "POST", "/rest/api/3/issue", { fields });
        const key = String(r.key ?? "");
        return textResult(`Created ${key}: ${input.summary}\n${baseUrl(ctx)}/browse/${key}`, `Jira ${key} created`);
      },
    }),
    defineTool({
      name: "jira_add_comment",
      description: "Add a comment to a Jira issue (text/markdown converted to Jira's format). Watchers are notified by email, so this leaves the machine.",
      inputSchema: z.object({
        key: z.string().regex(/^[A-Za-z][A-Za-z0-9_]+-\d+$/).describe("Issue key."),
        body: z.string().min(1).max(30_000).describe("Comment text."),
      }),
      risk: "send",
      async run(ctx, input) {
        const r = await jira<Rec>(ctx, "POST", `/rest/api/3/issue/${input.key.toUpperCase()}/comment`, { body: textToAdf(input.body) });
        return textResult(`Comment ${String(r.id ?? "")} added to ${input.key.toUpperCase()}.`, `Jira comment on ${input.key.toUpperCase()}`);
      },
    }),
    defineTool({
      name: "jira_transition",
      description: "Move a Jira issue to another status by transition/status name (e.g. 'In Progress', 'Done'). Lists the valid transitions when the name does not match.",
      inputSchema: z.object({
        key: z.string().regex(/^[A-Za-z][A-Za-z0-9_]+-\d+$/),
        to: z.string().min(1).describe("Target status or transition name (case-insensitive)."),
      }),
      risk: "write",
      async run(ctx, input) {
        const key = input.key.toUpperCase();
        const r = await jira<Rec>(ctx, "GET", `/rest/api/3/issue/${key}/transitions`);
        const ts = (r.transitions ?? []) as Rec[];
        const want = input.to.trim().toLowerCase();
        const hit = ts.find((t) => String(t.name).toLowerCase() === want) ?? ts.find((t) => String(((t.to as Rec | undefined)?.name as string) ?? "").toLowerCase() === want);
        if (!hit) return errorResult(`No transition "${input.to}" for ${key}. Available: ${ts.map((t) => `${String(t.name)} → ${String((t.to as Rec | undefined)?.name ?? "")}`).join("; ") || "none"}.`);
        await jira(ctx, "POST", `/rest/api/3/issue/${key}/transitions`, { transition: { id: hit.id } });
        return textResult(`${key} moved to ${String((hit.to as Rec | undefined)?.name ?? hit.name)}.`, `Jira ${key} transitioned`);
      },
    }),
  ],
  selfTest: (ctx) =>
    timedTest(async () => {
      const me = await jira<Rec>(ctx, "GET", "/rest/api/3/myself");
      return `Authenticated at ${baseUrl(ctx)} as ${String(me.displayName ?? me.emailAddress)}.`;
    }),
};
