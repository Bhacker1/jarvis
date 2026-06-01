import path from "node:path";
import type { JobDiffFile } from "@jarvis/shared";
import { WORKTREES_DIR } from "../config";
import { git, gitOk } from "./git";

export async function currentBranch(repo: string): Promise<string> {
  const r = await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return r.stdout.trim() || "main";
}

export async function createWorktree(repo: string, jobId: string, baseBranch: string) {
  const wt = path.join(WORKTREES_DIR, jobId);
  const branch = `jarvis/${jobId.slice(0, 8)}`;
  const baseSha = (await gitOk(repo, ["rev-parse", baseBranch])).trim();
  await gitOk(repo, ["worktree", "add", "-b", branch, wt, baseBranch]);
  return { path: wt, branch, baseSha };
}

export async function removeWorktree(repo: string, wt?: string | null, branch?: string | null) {
  if (wt) await git(repo, ["worktree", "remove", "--force", wt]);
  if (branch) await git(repo, ["branch", "-D", branch]);
}

/** Stage everything in the worktree and diff against the job's base commit. */
export async function captureDiff(wt: string, baseSha: string): Promise<JobDiffFile[]> {
  await git(wt, ["add", "-A"]);
  const nameStatus = (await git(wt, ["diff", "--cached", "--name-status", baseSha])).stdout.trim();
  if (!nameStatus) return [];
  const numstat = (await git(wt, ["diff", "--cached", "--numstat", baseSha])).stdout.trim();

  const counts = new Map<string, { a: number; d: number }>();
  for (const line of numstat.split("\n")) {
    if (!line) continue;
    const cols = line.split("\t");
    const a = cols[0] === "-" ? 0 : parseInt(cols[0], 10) || 0;
    const d = cols[1] === "-" ? 0 : parseInt(cols[1], 10) || 0;
    const fp = cols[cols.length - 1];
    counts.set(fp, { a, d });
  }

  const files: JobDiffFile[] = [];
  for (const line of nameStatus.split("\n")) {
    if (!line) continue;
    const cols = line.split("\t");
    const changeType = cols[0]?.[0] ?? "M";
    const fp = cols[cols.length - 1];
    let patch = (await git(wt, ["diff", "--cached", baseSha, "--", fp])).stdout;
    if (patch.length > 512_000) patch = patch.slice(0, 512_000) + "\n… (diff truncated)";
    const c = counts.get(fp) ?? { a: 0, d: 0 };
    files.push({ filePath: fp, changeType, additions: c.a, deletions: c.d, patch });
  }
  return files;
}

/** Commit all staged changes in the worktree if there are any. */
export async function commitAll(wt: string, message: string): Promise<boolean> {
  await git(wt, ["add", "-A"]);
  const status = (await git(wt, ["status", "--porcelain"])).stdout.trim();
  if (!status) return false;
  await gitOk(wt, ["commit", "-m", message]);
  return true;
}

export async function mergeBranch(repo: string, branch: string, message: string) {
  await gitOk(repo, ["merge", "--no-ff", branch, "-m", message]);
}
