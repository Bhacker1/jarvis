// JARVIS MCP toolbelt — a stdio MCP server that the `claude` brain session
// loads via --mcp-config. Each tool is a thin client of the daemon's own REST
// API, so the brain shares the daemon's DB + orchestrator state.
//
// IMPORTANT: stdout is the JSON-RPC channel. Never write to stdout — only stderr.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const PORT = process.env.JARVIS_PORT || "4321";
const BASE = `http://127.0.0.1:${PORT}`;

async function apiGet(path: string) {
  const r = await fetch(BASE + path);
  if (!r.ok) throw new Error(`GET ${path} -> ${r.status}`);
  return r.json();
}
async function apiSend(method: string, path: string, body?: unknown) {
  const r = await fetch(BASE + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(json?.error ? JSON.stringify(json.error) : `${method} ${path} -> ${r.status}`);
  return json;
}
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (e: unknown) => text(`Error: ${(e as Error).message}`);

const server = new McpServer({ name: "jarvis", version: "0.1.0" });

server.registerTool(
  "list_projects",
  {
    description: "List the user's registered git repositories that Claude Code jobs can run on.",
    inputSchema: {},
  },
  async () => {
    try {
      const projects = await apiGet("/api/projects");
      if (!projects.length) return text("No projects registered yet.");
      return text(projects.map((p: any) => `- ${p.name} (branch: ${p.defaultBranch ?? "?"})`).join("\n"));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "launch_claude_job",
  {
    description:
      "Launch an autonomous Claude Code job on one of the user's repositories. Use list_projects first to find the project name. The job runs in an isolated git worktree; the user reviews and approves the diff.",
    inputSchema: {
      projectName: z.string().describe("Name of the repo (from list_projects)"),
      title: z.string().describe("Short title for the job"),
      prompt: z.string().describe("Detailed instructions for Claude Code"),
      model: z.string().optional().describe("Optional model override"),
    },
  },
  async ({ projectName, title, prompt, model }) => {
    try {
      const projects = await apiGet("/api/projects");
      const q = projectName.toLowerCase();
      const project =
        projects.find((p: any) => p.name.toLowerCase() === q) ||
        projects.find((p: any) => p.name.toLowerCase().includes(q));
      if (!project) {
        return text(`No project matching "${projectName}". Available: ${projects.map((p: any) => p.name).join(", ")}`);
      }
      const job = await apiSend("POST", "/api/jobs", { projectId: project.id, title, prompt, model });
      return text(`Launched job "${title}" on ${project.name}. Job id: ${job.id} (status: ${job.status}). View at /code/detail/?id=${job.id}`);
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "list_jobs",
  {
    description: "List recent Claude Code jobs and their status.",
    inputSchema: {},
  },
  async () => {
    try {
      const jobs = await apiGet("/api/jobs");
      if (!jobs.length) return text("No jobs yet.");
      return text(
        jobs
          .slice(0, 15)
          .map((j: any) => `- [${j.status}] ${j.title} (${j.projectName ?? "?"}) id:${j.id}`)
          .join("\n"),
      );
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "get_job",
  {
    description: "Get the status and latest output of a specific Claude Code job by id.",
    inputSchema: { jobId: z.string() },
  },
  async ({ jobId }) => {
    try {
      const d: any = await apiGet(`/api/jobs/${jobId}`);
      const lastText = [...d.events].reverse().find((e: any) => e.type === "assistant")?.payload?.text;
      const result = [...d.events].reverse().find((e: any) => e.type === "result")?.payload;
      return text(
        `Job "${d.job.title}" — status: ${d.job.status}, turns: ${d.job.numTurns ?? 0}, cost: $${d.job.totalCostUsd ?? 0}.\n` +
          `Files changed: ${d.diffs.length}.\n` +
          (lastText ? `Last message: ${String(lastText).slice(0, 500)}` : "") +
          (result?.resultText ? `\nResult: ${String(result.resultText).slice(0, 500)}` : ""),
      );
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "create_task",
  {
    description: "Add a task to the user's task list.",
    inputSchema: { title: z.string(), notes: z.string().optional() },
  },
  async ({ title, notes }) => {
    try {
      const t = await apiSend("POST", "/api/tasks", { title, notes });
      return text(`Added task: "${t.title}".`);
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "list_tasks",
  {
    description: "List the user's open tasks.",
    inputSchema: {},
  },
  async () => {
    try {
      const tasks = await apiGet("/api/tasks");
      const open = tasks.filter((t: any) => t.status !== "done");
      if (!open.length) return text("No open tasks.");
      return text(open.map((t: any) => `- ${t.title} (id:${t.id})`).join("\n"));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "complete_task",
  {
    description: "Mark a task as done by its id.",
    inputSchema: { taskId: z.string() },
  },
  async ({ taskId }) => {
    try {
      const t = await apiSend("PATCH", `/api/tasks/${taskId}`, { status: "done" });
      return text(`Completed: "${t.title}".`);
    } catch (e) {
      return fail(e);
    }
  },
);

// ---- business / CRM ----------------------------------------------------

server.registerTool(
  "list_contacts",
  { description: "List the user's CRM contacts.", inputSchema: {} },
  async () => {
    try {
      const contacts = await apiGet("/api/contacts");
      if (!contacts.length) return text("No contacts yet.");
      return text(
        contacts
          .map((c: any) => `- ${c.name}${c.company ? ` (${c.company})` : ""}${c.email ? ` <${c.email}>` : ""} id:${c.id}`)
          .join("\n"),
      );
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "add_contact",
  {
    description: "Add a contact to the CRM.",
    inputSchema: {
      name: z.string(),
      email: z.string().optional(),
      company: z.string().optional(),
      notes: z.string().optional(),
    },
  },
  async (a) => {
    try {
      const c = await apiSend("POST", "/api/contacts", a);
      return text(`Added contact: ${c.name} (id:${c.id}).`);
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "list_deals",
  { description: "List deals in the sales pipeline with their stage.", inputSchema: {} },
  async () => {
    try {
      const deals = await apiGet("/api/deals");
      if (!deals.length) return text("No deals yet.");
      return text(
        deals
          .map((d: any) => `- [${d.stage}] ${d.title}${d.contactName ? ` — ${d.contactName}` : ""}${d.value ? ` ($${d.value})` : ""} id:${d.id}`)
          .join("\n"),
      );
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "add_deal",
  {
    description: "Create a deal in the pipeline.",
    inputSchema: {
      title: z.string(),
      stage: z.enum(["lead", "contacted", "proposal", "won", "lost"]).optional(),
      value: z.number().optional(),
      contactId: z.string().optional(),
    },
  },
  async (a) => {
    try {
      const d = await apiSend("POST", "/api/deals", a);
      return text(`Created deal "${d.title}" (stage: ${d.stage}, id:${d.id}).`);
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "update_deal",
  {
    description: "Update a deal's stage or next action.",
    inputSchema: {
      dealId: z.string(),
      stage: z.enum(["lead", "contacted", "proposal", "won", "lost"]).optional(),
      nextAction: z.string().optional(),
    },
  },
  async ({ dealId, ...patch }) => {
    try {
      const d = await apiSend("PATCH", `/api/deals/${dealId}`, patch);
      return text(`Updated "${d.title}" → stage ${d.stage}.`);
    } catch (e) {
      return fail(e);
    }
  },
);

// ---- email / calendar / briefing --------------------------------------

server.registerTool(
  "draft_email",
  {
    description:
      "Create a DRAFT email in the user's Gmail (never sends automatically — the user reviews and sends it).",
    inputSchema: { to: z.string(), subject: z.string(), body: z.string() },
  },
  async (a) => {
    try {
      const r = await apiSend("POST", "/api/google/draft", a);
      return text(`Draft created in Gmail (id:${r.draftId}). The user can review and send it.`);
    } catch (e) {
      return text(`Could not create draft: ${(e as Error).message}. (Is Google connected in Settings?)`);
    }
  },
);

server.registerTool(
  "list_calendar_events",
  { description: "List the user's upcoming Google Calendar events.", inputSchema: {} },
  async () => {
    try {
      const events = await apiGet("/api/google/events");
      if (events.error) return text(`Calendar unavailable: ${events.error}`);
      if (!events.length) return text("No upcoming events.");
      return text(events.map((e: any) => `- ${e.summary} — ${e.start ?? "?"}`).join("\n"));
    } catch (e) {
      return text(`Calendar unavailable: ${(e as Error).message}. (Is Google connected?)`);
    }
  },
);

server.registerTool(
  "daily_briefing",
  {
    description: "Get a summary of the user's day: open tasks, active deals, calendar events, and running jobs.",
    inputSchema: {},
  },
  async () => {
    try {
      const b = await apiGet("/api/briefing");
      const lines = [b.summary, ""];
      if (b.openTasks.length) lines.push("Tasks:", ...b.openTasks.map((t: any) => `  • ${t.title}`));
      if (b.activeDeals.length) lines.push("Deals:", ...b.activeDeals.map((d: any) => `  • [${d.stage}] ${d.title}`));
      if (b.events.length) lines.push("Calendar:", ...b.events.map((e: any) => `  • ${e.summary} (${e.start})`));
      return text(lines.join("\n"));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "summarize_health",
  {
    description: "Summarize the user's recent Apple Health data (sleep, steps, heart rate, HRV, etc.).",
    inputSchema: { days: z.number().optional() },
  },
  async ({ days }) => {
    try {
      const s = await apiGet(`/api/health/summary?days=${days ?? 30}`);
      if (!s.hasData) return text("No health data ingested yet. The user can upload their Apple Health export on the Health page.");
      const lines = s.series.map(
        (x: any) => `${x.label}: ${x.days ?? s.days}-day avg ${x.average?.toFixed(1)} ${x.unit || ""}, latest ${x.latest?.toFixed(1)}`,
      );
      return text(`Health (${s.days}d, ${s.totalDays} days of data):\n${lines.join("\n")}`);
    } catch (e) {
      return fail(e);
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
