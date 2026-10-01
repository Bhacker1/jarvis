// todoist connector — Todoist REST API v2 (https://api.todoist.com/rest/v2) with a
// personal API token (secret `todoist.token`).
import { z } from "zod/v4";
import type { Connector, ConnectorRequirement, ToolContext } from "@jarvis/core";
import { apiRequest, bearer, credentialStatus, defineTool, errorResult, requireSecret, textResult, timedTest } from "../_util/comms-common";

const API = "https://api.todoist.com/rest/v2";
const TOKEN_HINT = "Todoist → Settings → Integrations → Developer → copy the API token into `todoist.token`.";
const requirements: ConnectorRequirement[] = [{ key: "todoist.token", label: "Todoist API token", kind: "secret", help: TOKEN_HINT }];

type Rec = Record<string, unknown>;
type Ctx = Pick<ToolContext, "getSecret" | "getSetting" | "signal">;

async function todoist<T = unknown>(ctx: Ctx, method: string, path: string, body?: unknown, query?: Record<string, string | undefined>): Promise<T> {
  const token = requireSecret(ctx, "todoist.token", TOKEN_HINT);
  const r = await apiRequest<T>(API + path, { method, headers: bearer(token), body, query, service: "Todoist", signal: ctx.signal });
  return r.json as T;
}

export interface TodoistTask {
  id: string;
  content: string;
  description: string;
  due: string | null;
  dueString: string | null;
  priority: number; // 1 normal .. 4 urgent (API order)
  projectId: string | null;
  labels: string[];
  url: string;
}

export function shapeTask(t0: unknown): TodoistTask {
  const t = (t0 ?? {}) as Rec;
  const due = t.due as Rec | null | undefined;
  return {
    id: String(t.id ?? ""),
    content: String(t.content ?? ""),
    description: String(t.description ?? ""),
    due: due ? String(due.datetime ?? due.date ?? "") : null,
    dueString: due ? String(due.string ?? "") : null,
    priority: Number(t.priority ?? 1),
    projectId: t.project_id ? String(t.project_id) : null,
    labels: Array.isArray(t.labels) ? (t.labels as unknown[]).map(String) : [],
    url: String(t.url ?? ""),
  };
}

/** Todoist's API priority 4 = p1 (urgent) in the UI. */
export function priorityLabel(p: number): string {
  return p >= 4 ? "p1" : p === 3 ? "p2" : p === 2 ? "p3" : "";
}

export function renderTasks(tasks: TodoistTask[], projects: Map<string, string> = new Map()): string {
  if (!tasks.length) return "No tasks.";
  return tasks
    .map((t) => {
      const bits = [t.due ? `due ${t.dueString || t.due}` : null, priorityLabel(t.priority) || null, t.projectId && projects.get(t.projectId) ? `#${projects.get(t.projectId)}` : null, t.labels.length ? `@${t.labels.join(" @")}` : null].filter(Boolean);
      return `• ${t.content} (id ${t.id})${bits.length ? ` — ${bits.join(", ")}` : ""}${t.description ? `\n   ${t.description.slice(0, 200)}` : ""}`;
    })
    .join("\n");
}

async function projectMap(ctx: Ctx): Promise<Map<string, string>> {
  try {
    const ps = await todoist<Rec[]>(ctx, "GET", "/projects");
    return new Map(ps.map((p) => [String(p.id), String(p.name)]));
  } catch {
    return new Map();
  }
}

export const todoistConnector: Connector = {
  id: "todoist",
  name: "Todoist",
  category: "productivity",
  description: "Read today's and upcoming Todoist tasks, add tasks with natural-language due dates, and complete them.",
  icon: "check-square",
  requirements,
  guidance: "Todoist understands natural-language due dates ('tomorrow 9am', 'every monday') — pass them through in dueString rather than converting. Priority: 4 is the most urgent (shown as p1 in the app).",
  status: (ctx) => credentialStatus(ctx, requirements, "Token present."),
  tools: () => [
    defineTool({
      name: "todoist_tasks",
      description: "List active Todoist tasks: today (incl. overdue), upcoming 7 days, all, or a custom Todoist filter string. Returns content, id, due, priority, project and labels.",
      inputSchema: z.object({
        scope: z.enum(["today", "upcoming", "all", "filter"]).default("today").describe("today = overdue + today; upcoming = next 7 days; filter uses `filter`."),
        filter: z.string().max(200).optional().describe("Todoist filter syntax when scope=filter, e.g. 'p1 & #Work' or 'no date'."),
        project: z.string().optional().describe("Restrict to a project by name (case-insensitive)."),
        limit: z.number().int().min(1).max(200).default(50),
      }),
      risk: "read",
      async run(ctx, input) {
        const query: Record<string, string | undefined> = {};
        if (input.scope === "today") query.filter = "overdue | today";
        else if (input.scope === "upcoming") query.filter = "7 days";
        else if (input.scope === "filter") {
          if (!input.filter) return errorResult("scope=filter needs a `filter` string.");
          query.filter = input.filter;
        }
        const projects = await projectMap(ctx);
        if (input.project) {
          const hit = [...projects.entries()].find(([, name]) => name.toLowerCase() === input.project!.toLowerCase());
          if (!hit) return errorResult(`No Todoist project named "${input.project}". Projects: ${[...projects.values()].join(", ")}`);
          if (query.filter) query.filter = `(${query.filter}) & #${hit[1]}`;
          else query.project_id = hit[0];
        }
        const raw = await todoist<unknown[]>(ctx, "GET", "/tasks", undefined, query);
        const tasks = raw.map(shapeTask).sort((a, b) => (a.due ?? "9999").localeCompare(b.due ?? "9999") || b.priority - a.priority).slice(0, input.limit);
        return textResult(`${tasks.length} task(s) [${input.scope}${input.filter ? `: ${input.filter}` : ""}]:\n${renderTasks(tasks, projects)}`, `${tasks.length} Todoist tasks`);
      },
    }),
    defineTool({
      name: "todoist_add_task",
      description: "Add a Todoist task with optional natural-language due date, priority (1 normal … 4 urgent), project name, labels and description. Returns the new task id.",
      inputSchema: z.object({
        content: z.string().min(1).max(500).describe("Task text (Todoist markdown allowed)."),
        dueString: z.string().max(100).optional().describe("Natural-language due date, e.g. 'tomorrow at 5pm', 'every friday', 'Oct 12'."),
        priority: z.number().int().min(1).max(4).optional().describe("1 normal, 2, 3, 4 urgent (p1)."),
        project: z.string().optional().describe("Project name (case-insensitive). Default: Inbox."),
        labels: z.array(z.string()).max(10).optional().describe("Label names."),
        description: z.string().max(5000).optional(),
      }),
      risk: "write",
      async run(ctx, input) {
        const body: Rec = { content: input.content };
        if (input.dueString) body.due_string = input.dueString;
        if (input.priority) body.priority = input.priority;
        if (input.labels?.length) body.labels = input.labels;
        if (input.description) body.description = input.description;
        if (input.project) {
          const projects = await projectMap(ctx);
          const hit = [...projects.entries()].find(([, name]) => name.toLowerCase() === input.project!.toLowerCase());
          if (!hit) return errorResult(`No Todoist project named "${input.project}". Projects: ${[...projects.values()].join(", ")}`);
          body.project_id = hit[0];
        }
        const t = shapeTask(await todoist(ctx, "POST", "/tasks", body));
        return textResult(`Added "${t.content}" (id ${t.id})${t.due ? `, due ${t.dueString || t.due}` : ""}.`, `Todoist task added`);
      },
    }),
    defineTool({
      name: "todoist_complete_task",
      description: "Mark a Todoist task as completed by id (get ids from todoist_tasks). Recurring tasks advance to the next occurrence.",
      inputSchema: z.object({ taskId: z.string().min(1).describe("Task id.") }),
      risk: "write",
      async run(ctx, input) {
        await todoist(ctx, "POST", `/tasks/${encodeURIComponent(input.taskId)}/close`);
        return textResult(`Task ${input.taskId} completed.`, "Todoist task completed");
      },
    }),
    defineTool({
      name: "todoist_projects",
      description: "List Todoist projects (name, id, favourite).",
      inputSchema: z.object({}),
      risk: "read",
      async run(ctx) {
        const ps = await todoist<Rec[]>(ctx, "GET", "/projects");
        return textResult(ps.map((p) => `• ${String(p.name)} (id ${String(p.id)})${p.is_favorite ? " ★" : ""}${p.is_inbox_project ? " [inbox]" : ""}`).join("\n") || "No projects.", `${ps.length} Todoist projects`);
      },
    }),
  ],
  selfTest: (ctx) =>
    timedTest(async () => {
      const ps = await todoist<Rec[]>(ctx, "GET", "/projects");
      return `Token works: ${ps.length} project(s) visible.`;
    }),
};
