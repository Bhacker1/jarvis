import type { CreateJobRequest, Job } from "@jarvis/shared";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db/client";
import { jobs } from "../db/schema";
import * as repo from "../db/repo";
import { hub } from "../server/ws";
import { now } from "../util/ids";
import { log } from "../util/log";
import { queue } from "./queue";
import { queueInput } from "./engine";
import { commitAll, mergeBranch, removeWorktree } from "./worktree";

export { queue };

export function createJob(req: CreateJobRequest): Job {
  const project = repo.getProject(req.projectId);
  if (!project) throw new Error("project not found");
  const job = repo.createJob({
    projectId: req.projectId,
    title: req.title,
    prompt: req.prompt,
    // jobs.defaultModel pins jobs that do not name a model, so they never inherit
    // whatever Claude Code's own default happens to be.
    model: req.model ?? (repo.getSetting<string | null>("jobs.defaultModel", null) || null),
    permissionMode: req.permissionMode ?? "bypassPermissions",
  });
  hub.global("job_created", { jobId: job.id, title: job.title });
  queue.enqueue();
  return job;
}

export function continueJob(jobId: string, text: string): Job {
  const job = repo.getJob(jobId);
  if (!job) throw new Error("job not found");
  if (queue.isRunning(jobId)) throw new Error("job is currently running");
  queueInput(jobId, text);
  repo.updateJob(jobId, { status: "queued", finishedAt: null, error: null });
  queue.enqueue();
  return repo.getJob(jobId)!;
}

export function cancelJob(jobId: string) {
  if (queue.isRunning(jobId)) {
    queue.abort(jobId);
    return;
  }
  // Queued but not yet running: mark cancelled so tick() won't pick it up.
  const job = repo.getJob(jobId);
  if (job && job.status === "queued") {
    repo.updateJob(jobId, { status: "cancelled", finishedAt: now() });
    hub.global("job_status", { jobId, status: "cancelled", title: job.title });
  }
}

export async function approveJob(jobId: string): Promise<Job> {
  const job = repo.getJob(jobId);
  if (!job) throw new Error("job not found");
  if (queue.isRunning(jobId)) throw new Error("job is currently running");
  if (!job.branch || !job.worktreePath) throw new Error("job has no worktree to merge");
  const project = repo.getProject(job.projectId);
  if (!project) throw new Error("project not found");
  await commitAll(job.worktreePath, `JARVIS: ${job.title} (${jobId.slice(0, 8)})`);
  await mergeBranch(project.path, job.branch, `Merge JARVIS job: ${job.title}`);
  await removeWorktree(project.path, job.worktreePath, null); // keep merged branch
  repo.updateJob(jobId, { review: "approved" });
  hub.global("job_status", { jobId, status: job.status, review: "approved", title: job.title });
  return repo.getJob(jobId)!;
}

export async function rejectJob(jobId: string): Promise<Job> {
  const job = repo.getJob(jobId);
  if (!job) throw new Error("job not found");
  if (queue.isRunning(jobId)) throw new Error("job is currently running");
  const project = repo.getProject(job.projectId);
  if (project) await removeWorktree(project.path, job.worktreePath, job.branch);
  repo.updateJob(jobId, { review: "rejected" });
  hub.global("job_status", { jobId, status: job.status, review: "rejected", title: job.title });
  return repo.getJob(jobId)!;
}

/** Jobs left "running" by a daemon crash can't resume their subprocess. */
export function recoverOnBoot() {
  const stuck = db
    .select()
    .from(jobs)
    .where(inArray(jobs.status, ["running", "needs_input"]))
    .all();
  for (const j of stuck) {
    db.update(jobs)
      .set({ status: "failed", error: "interrupted by daemon restart", finishedAt: now() })
      .where(eq(jobs.id, j.id))
      .run();
  }
  if (stuck.length) log(`recovered ${stuck.length} interrupted job(s)`);
}
