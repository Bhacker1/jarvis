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

const transport = new StdioServerTransport();
await server.connect(transport);
