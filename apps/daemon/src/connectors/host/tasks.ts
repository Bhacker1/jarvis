// Host connector: Mark I tasks (apps/daemon/src/db/repo.ts createTask/listTasks/updateTask/deleteTask).
import { z } from "zod/v4";
import type { Connector, Tool } from "@jarvis/core";
import type { Task } from "@jarvis/shared";
import * as repo from "../../db/repo";
import { now } from "../../util/ids";
import { defineTool, fmtWhen, jsonResult, parseWhen, ready, resolveId, textResult, userTz } from "./_util";

const WhenSchema = z
  .union([z.string(), z.number()])
  .optional()
  .describe("Due date/time: ISO 8601 (2026-10-03T15:00), YYYY-MM-DD (= 09:00 that day) or epoch ms. Omit for no due date.");

export function renderTask(t: Task, tz?: string): string {
  const bits = [t.status !== "todo" ? t.status : null, t.priority != null ? `p${t.priority}` : null, t.dueAt ? `due ${fmtWhen(t.dueAt, tz)}` : null].filter(Boolean);
  return `• ${t.title} (id ${t.id.slice(0, 8)})${bits.length ? ` — ${bits.join(", ")}` : ""}${t.notes ? `\n   ${t.notes.slice(0, 200)}` : ""}`;
}

export function taskTools(): Tool[] {
  return [
    defineTool({
      name: "create_task",
      description: "Create a task on the user's JARVIS task list. Returns the created task (id, title, status, dueAt).",
      inputSchema: z.object({
        title: z.string().min(1).max(300).describe("Short imperative title."),
        notes: z.string().max(4000).optional().describe("Optional details."),
        dueAt: WhenSchema,
        priority: z.number().int().min(1).max(3).optional().describe("1 = highest, 3 = lowest."),
      }),
      risk: "write",
      run(ctx, input) {
        const dueAt = parseWhen(input.dueAt);
        if (input.dueAt !== undefined && input.dueAt !== "" && dueAt === null) throw new Error(`could not parse dueAt "${String(input.dueAt)}"`);
        const source = ctx.actor.kind === "agent" ? "jarvis" : ctx.actor.kind === "pulse" ? "pulse" : ctx.actor.kind === "protocol" ? "protocol" : "user";
        const task = repo.createTask({ title: input.title.trim(), notes: input.notes ?? null, dueAt, priority: input.priority ?? null, source });
        return jsonResult(task, `Created task "${task.title}"`);
      },
    }),
    defineTool({
      name: "list_tasks",
      description: "List the user's tasks. Defaults to open tasks (todo + doing), newest first. Returns ids (use the first 8 chars elsewhere).",
      inputSchema: z.object({
        status: z.enum(["open", "todo", "doing", "done", "all"]).default("open").describe("open = todo + doing."),
        q: z.string().max(200).optional().describe("Filter by substring in title/notes."),
        limit: z.number().int().min(1).max(200).default(50),
      }),
      risk: "read",
      run(ctx, input) {
        const q = input.q?.trim().toLowerCase();
        const tasks = repo
          .listTasks()
          .filter((t) => (input.status === "all" ? true : input.status === "open" ? t.status !== "done" : t.status === input.status))
          .filter((t) => !q || t.title.toLowerCase().includes(q) || (t.notes ?? "").toLowerCase().includes(q))
          .slice(0, input.limit);
        if (!tasks.length) return textResult(input.status === "open" ? "No open tasks." : "No matching tasks.", "no tasks");
        const tz = userTz(ctx);
        return {
          content: [
            { type: "text", text: tasks.map((t) => renderTask(t, tz)).join("\n") },
            { type: "json", value: tasks },
          ],
          summary: `${tasks.length} task${tasks.length === 1 ? "" : "s"}`,
        };
      },
    }),
    defineTool({
      name: "complete_task",
      description: "Mark a task done (or reopen it with done=false). Accepts the full id or a ≥6-char prefix.",
      inputSchema: z.object({
        id: z.string().min(1).describe("Task id or id prefix."),
        done: z.boolean().default(true),
      }),
      risk: "write",
      run(_ctx, input) {
        const task = resolveId(repo.listTasks(), input.id, "Task");
        repo.updateTask(task.id, input.done ? { status: "done", completedAt: now() } : { status: "todo", completedAt: null });
        const updated = repo.getTask(task.id)!;
        return jsonResult(updated, `${input.done ? "Completed" : "Reopened"} "${updated.title}"`);
      },
    }),
    defineTool({
      name: "delete_task",
      description: "Permanently delete a task. Prefer complete_task unless the user explicitly wants it gone.",
      inputSchema: z.object({ id: z.string().min(1).describe("Task id or id prefix.") }),
      risk: "destructive",
      run(_ctx, input) {
        const task = resolveId(repo.listTasks(), input.id, "Task");
        repo.deleteTask(task.id);
        return textResult(`Deleted task "${task.title}" (${task.id.slice(0, 8)}).`, `Deleted "${task.title}"`);
      },
    }),
  ];
}

export const tasksConnector: Connector = {
  id: "tasks",
  name: "Tasks",
  category: "productivity",
  icon: "check-square",
  description: "The user's built-in JARVIS task list (create, list, complete, delete).",
  requirements: [],
  guidance: "Tasks are the user's own lightweight to-do list inside JARVIS (distinct from Todoist/Reminders). Use create_task for anything the user asks you to remember to do; confirm in one line. Use list_tasks before completing or deleting so you act on the right id.",
  status: () => {
    try {
      const open = repo.listTasks().filter((t) => t.status !== "done").length;
      return ready(`${open} open task${open === 1 ? "" : "s"}`);
    } catch (e) {
      return { state: "error", detail: (e as Error).message };
    }
  },
  tools: () => taskTools(),
  async selfTest() {
    const t0 = Date.now();
    try {
      const n = repo.listTasks().length;
      return { ok: true, detail: `${n} task${n === 1 ? "" : "s"} in the database`, durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
};
