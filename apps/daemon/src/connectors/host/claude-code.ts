// Host connector: the Mark I Claude Code orchestrator (projects, jobs, review).
import fs from "node:fs";
import { z } from "zod/v4";
import type { Connector, Tool } from "@jarvis/core";
import type { Job, Project } from "@jarvis/shared";
import { CLAUDE_BIN } from "../../config";
import * as repo from "../../db/repo";
import * as orch from "../../orchestrator";
import { describeProgress, progressPhrase } from "../../orchestrator/progress";
import { withProgress } from "../../orchestrator/progress-tracker";
import { defineTool, fmtWhen, jsonResult, needsSetup, ready, resolveId, textResult, userTz } from "./_util";

function resolveProject(ref: string): Project {
  const projects = repo.listProjects();
  try {
    return resolveId(projects, ref, "Project");
  } catch {
    const needle = ref.trim().toLowerCase();
    const hits = projects.filter((p) => p.name.toLowerCase() === needle || p.path.toLowerCase() === needle || p.path.toLowerCase().endsWith(`/${needle}`));
    if (hits.length === 1) return hits[0]!;
    if (hits.length > 1) throw new Error(`project "${ref}" is ambiguous: ${hits.map((p) => p.name).join(", ")}`);
    const fuzzy = projects.filter((p) => p.name.toLowerCase().includes(needle));
    if (fuzzy.length === 1) return fuzzy[0]!;
    throw new Error(`project "${ref}" not found (use list_projects)`);
  }
}

/** Last assistant text + final result text from the persisted job event stream. */
export function jobTranscriptTail(jobId: string): { lastAssistantText: string | null; resultText: string | null; toolUses: number } {
  const events = repo.listJobEvents(jobId, 0);
  let lastAssistantText: string | null = null;
  let resultText: string | null = null;
  let toolUses = 0;
  for (const ev of events) {
    const p = (ev.payload ?? {}) as Record<string, unknown>;
    if (ev.type === "assistant" && typeof p.text === "string" && p.text.trim()) lastAssistantText = p.text;
    else if (ev.type === "result" && typeof p.resultText === "string" && p.resultText.trim()) resultText = p.resultText;
    else if (ev.type === "tool_use") toolUses++;
  }
  return { lastAssistantText, resultText, toolUses };
}

export function renderJob(j: Job, tz?: string): string {
  const bits = [j.status, describeProgress(j), j.review ? `review: ${j.review}` : null, j.projectName ?? null, j.totalCostUsd != null ? `$${j.totalCostUsd.toFixed(2)}` : null, fmtWhen(j.createdAt, tz)].filter(Boolean);
  return `• ${j.title} (id ${j.id.slice(0, 8)}) — ${bits.join(", ")}${j.error ? `\n   error: ${j.error.slice(0, 160)}` : ""}`;
}

export function claudeCodeTools(): Tool[] {
  return [
    defineTool({
      name: "list_projects",
      description: "List the git projects JARVIS can run Claude Code jobs in (name, path, default branch). Registered projects are the ones the user opted in.",
      inputSchema: z.object({ registeredOnly: z.boolean().default(true) }),
      risk: "read",
      run(_ctx, input) {
        const list = repo.listProjects().filter((p) => !input.registeredOnly || p.registered);
        if (!list.length) return textResult(input.registeredOnly ? "No registered projects. The user can register one in Claude Code → Projects." : "No projects discovered.", "no projects");
        return {
          content: [{ type: "text", text: list.map((p) => `• ${p.name} (id ${p.id.slice(0, 8)}) — ${p.path}${p.defaultBranch ? ` [${p.defaultBranch}]` : ""}${p.registered ? "" : " (not registered)"}`).join("\n") }, { type: "json", value: list }],
          summary: `${list.length} project${list.length === 1 ? "" : "s"}`,
        };
      },
    }),
    defineTool({
      name: "launch_claude_job",
      description:
        "Launch a Claude Code coding job in a project. It runs in an isolated git worktree; when it finishes the diff waits for review (approve_job merges, reject_job discards). Returns the job id — progress arrives as a job.finished event.",
      inputSchema: z.object({
        project: z.string().min(1).describe("Project id, id prefix, name or path."),
        title: z.string().min(1).max(200).describe("Short title for the job."),
        prompt: z.string().min(1).max(20_000).describe("Full instructions for Claude Code — be specific about files, behaviour and verification."),
        model: z.string().max(100).optional().describe("Override the default Claude Code model."),
      }),
      // The job runs Claude Code with bypassPermissions on a model-supplied prompt:
      // that is arbitrary code execution, so launching always asks the user.
      risk: "destructive",
      run(_ctx, input) {
        const project = resolveProject(input.project);
        if (!project.registered) throw new Error(`project "${project.name}" is not registered for jobs — ask the user to register it in Claude Code → Projects`);
        const job = orch.createJob({ projectId: project.id, title: input.title.trim(), prompt: input.prompt, model: input.model });
        return jsonResult({ id: job.id, status: job.status, project: project.name, title: job.title }, `Launched "${job.title}" in ${project.name}`);
      },
    }),
    defineTool({
      name: "list_jobs",
      description: "List recent Claude Code jobs with status and review state. Running/queued jobs include estimated progress and time left.",
      inputSchema: z.object({
        status: z.enum(["queued", "running", "needs_input", "succeeded", "failed", "cancelled", "active", "all"]).default("all").describe("active = queued/running/needs_input."),
        limit: z.number().int().min(1).max(100).default(20),
      }),
      risk: "read",
      run(ctx, input) {
        const ACTIVE = new Set(["queued", "running", "needs_input"]);
        const list = withProgress(
          repo
            .listJobs(200)
            .filter((j) => (input.status === "all" ? true : input.status === "active" ? ACTIVE.has(j.status) : j.status === input.status))
            .slice(0, input.limit),
        );
        if (!list.length) return textResult("No matching jobs.", "no jobs");
        const tz = userTz(ctx);
        return { content: [{ type: "text", text: list.map((j) => renderJob(j, tz)).join("\n") }, { type: "json", value: list }], summary: `${list.length} job${list.length === 1 ? "" : "s"}` };
      },
    }),
    defineTool({
      name: "get_job",
      description: "Get one Claude Code job: status, last assistant message, final result text, number of changed files and (optionally) the file list. For a running or queued job also the estimated progress % and time left.",
      inputSchema: z.object({
        id: z.string().min(1).describe("Job id or ≥6-char prefix."),
        includeFiles: z.boolean().default(true),
      }),
      risk: "read",
      run(_ctx, input) {
        const job = withProgress([resolveId(repo.listJobs(500), input.id, "Job")])[0]!;
        const diffs = repo.listDiffs(job.id);
        const progress = progressPhrase(job);
        const tail = jobTranscriptTail(job.id);
        const value = {
          id: job.id,
          title: job.title,
          project: job.projectName ?? job.projectId,
          status: job.status,
          review: job.review ?? null,
          error: job.error ?? null,
          numTurns: job.numTurns ?? null,
          totalCostUsd: job.totalCostUsd ?? null,
          createdAt: job.createdAt,
          finishedAt: job.finishedAt ?? null,
          progress: job.progress ?? null,
          etaSec: job.etaSec ?? null,
          queuePosition: job.queuePosition ?? null,
          startsInSec: job.startsInSec ?? null,
          lastAssistantText: tail.lastAssistantText,
          resultText: tail.resultText,
          toolUses: tail.toolUses,
          diffCount: diffs.length,
          files: input.includeFiles ? diffs.map((d) => ({ path: d.filePath, change: d.changeType, additions: d.additions, deletions: d.deletions })) : undefined,
        };
        const text = [
          `${job.title} — ${job.status}${job.review ? ` (review ${job.review})` : ""}`,
          progress == null ? null : `${job.status === "queued" ? "Queue" : "Progress"}: ${progress} (estimate)`,
          job.error ? `Error: ${job.error}` : null,
          tail.resultText ? `Result: ${tail.resultText.slice(0, 4000)}` : tail.lastAssistantText ? `Last message: ${tail.lastAssistantText.slice(0, 4000)}` : null,
          `${diffs.length} changed file${diffs.length === 1 ? "" : "s"}${input.includeFiles && diffs.length ? `: ${diffs.map((d) => d.filePath).slice(0, 30).join(", ")}` : ""}`,
        ]
          .filter(Boolean)
          .join("\n");
        return { content: [{ type: "text", text }, { type: "json", value }], summary: `${job.title}: ${job.status}` };
      },
    }),
    defineTool({
      name: "approve_job",
      description: "Approve a finished Claude Code job: commits its worktree and MERGES the branch into the project. Irreversible without git; only after the user has reviewed or explicitly asked.",
      inputSchema: z.object({ id: z.string().min(1) }),
      risk: "send",
      async run(_ctx, input) {
        const job = resolveId(repo.listJobs(500), input.id, "Job");
        if (job.review === "approved") return textResult(`Job "${job.title}" was already approved and merged.`, "already approved");
        const merged = await orch.approveJob(job.id);
        return jsonResult({ id: merged.id, title: merged.title, review: merged.review, branch: merged.branch }, `Merged "${merged.title}"`);
      },
    }),
    defineTool({
      name: "reject_job",
      description: "Reject a Claude Code job: removes its worktree and branch, discarding the changes.",
      inputSchema: z.object({ id: z.string().min(1) }),
      risk: "destructive",
      async run(_ctx, input) {
        const job = resolveId(repo.listJobs(500), input.id, "Job");
        if (job.review) return textResult(`Job "${job.title}" was already ${job.review}.`, `already ${job.review}`);
        const rejected = await orch.rejectJob(job.id);
        return jsonResult({ id: rejected.id, title: rejected.title, review: rejected.review }, `Rejected "${rejected.title}"`);
      },
    }),
  ];
}

export const claudeCodeConnector: Connector = {
  id: "claude_code",
  name: "Claude Code",
  category: "dev",
  icon: "terminal",
  description: "Delegate coding work to Claude Code jobs running in isolated git worktrees, then review, approve (merge) or reject the result.",
  requirements: [{ key: "claude", label: "claude CLI", kind: "binary", help: `Install Claude Code (npm i -g @anthropic-ai/claude-code) and log in; expected at ${CLAUDE_BIN} or set JARVIS_CLAUDE_BIN.` }],
  guidance:
    "For coding tasks longer than a quick answer, launch a Claude Code job with a precise prompt (files, expected behaviour, how to verify) rather than writing the code yourself. Report the job id; when a job.finished event arrives, summarise the result and ask whether to approve (merge) or reject. Never approve a job the user has not seen unless they asked you to auto-merge.",
  status: () => {
    const hasBin = fs.existsSync(CLAUDE_BIN);
    if (!hasBin) return needsSetup(`claude CLI not found at ${CLAUDE_BIN}`, ["claude"]);
    const projects = repo.listProjects().filter((p) => p.registered).length;
    const running = repo.countJobs("running");
    return ready(`${projects} registered project${projects === 1 ? "" : "s"}${running ? `, ${running} running` : ""}`);
  },
  tools: () => claudeCodeTools(),
  async selfTest() {
    const t0 = Date.now();
    const hasBin = fs.existsSync(CLAUDE_BIN);
    return { ok: hasBin, detail: hasBin ? `claude at ${CLAUDE_BIN}; ${repo.listProjects().length} projects, ${repo.countJobs()} jobs` : `claude CLI missing at ${CLAUDE_BIN}`, durationMs: Date.now() - t0 };
  },
};
