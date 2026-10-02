// git connector — local repository inspection and the two mutations JARVIS is
// allowed to make: commit everything (write) and push the current branch (send).
// Never force-pushes, never rewrites history, never touches other remotes.
//
// Repo path: tool param `repo` (absolute or ~/path) → setting `dev.defaultRepo`.
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod/v4";
import type { Connector, ConnectorContext, Tool, ToolContext } from "@jarvis/core";
import { binaryStatus, capText, clampInt, defineTool, describeRun, errorResult, jsonResult, runCmd, settingString, textResult, which } from "../_util/dev-common";

const GIT_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 120_000;

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return p;
}

/** Resolve the repo directory from the param or the default setting; throws a helpful error. */
export function resolveRepo(ctx: Pick<ToolContext, "getSetting">, repo?: string | null): string {
  const raw = (repo && repo.trim()) || settingString(ctx as never, "dev.defaultRepo");
  if (!raw) throw new Error("No repository given and setting `dev.defaultRepo` is empty. Pass `repo` (absolute path) or set dev.defaultRepo.");
  const dir = isAbsolute(expandHome(raw)) ? expandHome(raw) : resolve(process.cwd(), expandHome(raw));
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`Repository path does not exist or is not a directory: ${dir}`);
  return dir;
}

async function git(args: string[], cwd: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}) {
  return runCmd(["git", ...args], { cwd, timeoutMs: opts.timeoutMs ?? GIT_TIMEOUT_MS, signal: opts.signal, env: { GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", PAGER: "cat" } });
}

async function ensureRepo(cwd: string, signal?: AbortSignal): Promise<string> {
  const r = await git(["rev-parse", "--show-toplevel"], cwd, { signal });
  if (r.exitCode !== 0) throw new Error(`${cwd} is not inside a git repository (${r.stderr.trim() || "git rev-parse failed"})`);
  return r.stdout.trim();
}

const repoField = z.string().optional().describe("Absolute path (or ~/path) of the repository. Omit to use setting `dev.defaultRepo`.");

/** Parse `git status --porcelain=v1 -b` into structured data (pure). */
export function parsePorcelainStatus(text: string): {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: { path: string; code: string }[];
  unstaged: { path: string; code: string }[];
  untracked: string[];
  conflicted: string[];
} {
  const out = { branch: null as string | null, upstream: null as string | null, ahead: 0, behind: 0, staged: [] as { path: string; code: string }[], unstaged: [] as { path: string; code: string }[], untracked: [] as string[], conflicted: [] as string[] };
  for (const line of text.split("\n")) {
    if (!line) continue;
    if (line.startsWith("## ")) {
      const head = line.slice(3);
      const m = /^([^.\s]+(?:\.[^.\s]+)*?)(?:\.\.\.(\S+))?(?:\s+\[(.*)\])?$/.exec(head);
      if (m) {
        out.branch = m[1] === "HEAD (no branch)" ? null : (m[1] ?? null);
        out.upstream = m[2] ?? null;
        const ab = m[3] ?? "";
        const a = /ahead (\d+)/.exec(ab);
        const b = /behind (\d+)/.exec(ab);
        if (a) out.ahead = Number(a[1]);
        if (b) out.behind = Number(b[1]);
      } else if (head.startsWith("No commits yet on ")) {
        out.branch = head.slice("No commits yet on ".length);
      }
      continue;
    }
    const x = line[0] ?? " ";
    const y = line[1] ?? " ";
    const path = line.slice(3);
    if (x === "?" && y === "?") out.untracked.push(path);
    else if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) out.conflicted.push(path);
    else {
      if (x !== " ") out.staged.push({ path, code: x });
      if (y !== " ") out.unstaged.push({ path, code: y });
    }
  }
  return out;
}

function statusTool(): Tool {
  return defineTool({
    name: "git_status",
    description:
      "Show the working-tree state of a git repository: current branch, upstream and ahead/behind counts, staged, unstaged, untracked and conflicted files. Read-only. Use before committing or when the user asks what has changed.",
    inputSchema: z.object({ repo: repoField }),
    risk: "read",
    async run(ctx, input) {
      const cwd = await ensureRepo(resolveRepo(ctx, input.repo), ctx.signal);
      const r = await git(["status", "--porcelain=v1", "-b", "--untracked-files=normal"], cwd, { signal: ctx.signal });
      if (r.exitCode !== 0) return errorResult(describeRun(r, { label: "git status failed" }));
      const parsed = parsePorcelainStatus(r.stdout);
      const changes = parsed.staged.length + parsed.unstaged.length + parsed.untracked.length + parsed.conflicted.length;
      return jsonResult({ repo: cwd, ...parsed, clean: changes === 0 }, `${parsed.branch ?? "detached"}: ${changes === 0 ? "clean" : `${changes} change(s)`}`);
    },
  });
}

/**
 * A ref / range the model may pass to git positionally: no leading dash (so it
 * can never be parsed as an option such as --output=<file>), no whitespace or
 * shell-ish characters. Allows A..B and A...B ranges, HEAD~2, @{u}, refs/heads/x.
 */
export function isSafeRef(ref: string): boolean {
  return ref.length <= 256 && !ref.startsWith("-") && /^[A-Za-z0-9._\/~^@{}-]+$/.test(ref);
}

function logTool(): Tool {
  return defineTool({
    name: "git_log",
    description: "List recent commits (hash, author, relative date, subject) of a repository, optionally for one branch/ref or path. Read-only.",
    inputSchema: z.object({
      repo: repoField,
      ref: z.string().optional().describe("Branch, tag or commit to start from (default HEAD)."),
      path: z.string().optional().describe("Limit to commits touching this file or directory (relative to the repo)."),
      limit: z.number().int().min(1).max(200).optional().describe("Max commits to return (default 20)."),
    }),
    risk: "read",
    async run(ctx, input) {
      const cwd = await ensureRepo(resolveRepo(ctx, input.repo), ctx.signal);
      const limit = clampInt(input.limit, 20, 1, 200);
      const args = ["log", `-n${limit}`, "--date=relative", "--pretty=format:%h%x1f%an%x1f%ad%x1f%s"];
      if (input.ref) {
        if (!isSafeRef(input.ref)) return errorResult(`Invalid ref: ${input.ref}`);
        args.push(input.ref);
      }
      if (input.path) args.push("--", input.path);
      const r = await git(args, cwd, { signal: ctx.signal });
      if (r.exitCode !== 0) return errorResult(describeRun(r, { label: "git log failed" }));
      const commits = r.stdout
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const [hash, author, date, subject] = l.split("\x1f");
          return { hash, author, date, subject };
        });
      return jsonResult({ repo: cwd, ref: input.ref ?? "HEAD", commits }, `${commits.length} commit(s)`);
    },
  });
}

function diffTool(): Tool {
  return defineTool({
    name: "git_diff",
    description:
      "Show a unified diff. By default: unstaged changes in the working tree. `staged:true` shows the index; `ref` compares the working tree to a commit/branch, or pass `ref` like 'main..feature'. `statOnly` returns only the per-file summary. Read-only; output capped to ~20k chars.",
    inputSchema: z.object({
      repo: repoField,
      staged: z.boolean().optional().describe("Diff the staged changes (index) instead of the working tree."),
      ref: z.string().optional().describe("Commit/branch or range (A..B) to diff against."),
      path: z.string().optional().describe("Limit the diff to this path."),
      statOnly: z.boolean().optional().describe("Only the --stat summary, no hunks."),
    }),
    risk: "read",
    async run(ctx, input) {
      const cwd = await ensureRepo(resolveRepo(ctx, input.repo), ctx.signal);
      const args = ["diff", "--no-color"];
      if (input.staged) args.push("--cached");
      if (input.statOnly) args.push("--stat");
      if (input.ref) {
        if (!isSafeRef(input.ref)) return errorResult(`Invalid ref: ${input.ref}`);
        args.push(input.ref);
      }
      if (input.path) args.push("--", input.path);
      const r = await git(args, cwd, { signal: ctx.signal });
      if (r.exitCode !== 0 && r.exitCode !== 1) return errorResult(describeRun(r, { label: "git diff failed" }));
      const text = r.stdout.trim();
      return textResult(text ? text : "(no differences)", text ? `${text.split("\n").filter((l) => l.startsWith("diff --git")).length} file(s) differ` : "no differences");
    },
  });
}

function branchesTool(): Tool {
  return defineTool({
    name: "git_branches",
    description: "List local (and optionally remote) branches with their last commit and upstream; marks the current branch. Read-only.",
    inputSchema: z.object({
      repo: repoField,
      remote: z.boolean().optional().describe("Include remote-tracking branches."),
    }),
    risk: "read",
    async run(ctx, input) {
      const cwd = await ensureRepo(resolveRepo(ctx, input.repo), ctx.signal);
      const args = ["branch", "--no-color", "--format=%(HEAD)%1f%(refname:short)%1f%(upstream:short)%1f%(objectname:short)%1f%(committerdate:relative)%1f%(contents:subject)"];
      if (input.remote) args.push("-a");
      const r = await git(args, cwd, { signal: ctx.signal });
      if (r.exitCode !== 0) return errorResult(describeRun(r, { label: "git branch failed" }));
      const branches = r.stdout
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const [head, name, upstream, sha, date, subject] = l.split("\x1f");
          return { name, current: head === "*", upstream: upstream || null, sha, date, subject };
        });
      return jsonResult({ repo: cwd, branches }, `${branches.length} branch(es)`);
    },
  });
}

function commitAllTool(): Tool {
  return defineTool({
    name: "git_commit_all",
    description:
      "Stage every change in the repository (`git add -A`, including untracked files) and create one commit with the given message. Local only — nothing leaves the machine. Fails if there is nothing to commit or if there are merge conflicts. Use git_status first to know what will be included.",
    inputSchema: z.object({
      repo: repoField,
      message: z.string().min(1).max(4000).describe("Commit message. First line is the subject; keep it under 72 chars."),
    }),
    risk: "write",
    async run(ctx, input) {
      const cwd = await ensureRepo(resolveRepo(ctx, input.repo), ctx.signal);
      const st = await git(["status", "--porcelain=v1"], cwd, { signal: ctx.signal });
      if (st.exitCode !== 0) return errorResult(describeRun(st, { label: "git status failed" }));
      const parsed = parsePorcelainStatus(st.stdout);
      if (parsed.conflicted.length) return errorResult(`Refusing to commit: ${parsed.conflicted.length} conflicted file(s): ${parsed.conflicted.slice(0, 10).join(", ")}`);
      if (!st.stdout.trim()) return errorResult("Nothing to commit — the working tree is clean.");
      const add = await git(["add", "-A"], cwd, { signal: ctx.signal });
      if (add.exitCode !== 0) return errorResult(describeRun(add, { label: "git add failed" }));
      const c = await git(["commit", "-m", input.message], cwd, { signal: ctx.signal });
      if (c.exitCode !== 0) return errorResult(describeRun(c, { label: "git commit failed" }));
      const sha = await git(["rev-parse", "--short", "HEAD"], cwd, { signal: ctx.signal });
      const files = parsed.staged.length + parsed.unstaged.length + parsed.untracked.length;
      ctx.log("info", "git_commit_all", { repo: cwd, sha: sha.stdout.trim(), files });
      return textResult(`Committed ${sha.stdout.trim()} on ${parsed.branch ?? "HEAD"} (${files} file(s)).\n${capText(c.stdout.trim(), 2000)}`, `committed ${sha.stdout.trim()}`);
    },
  });
}

function pushTool(): Tool {
  return defineTool({
    name: "git_push",
    description:
      "Push the current branch to its remote (`origin` by default), setting the upstream when there is none. Never force-pushes and never deletes remote branches. This publishes commits off the machine, so it requires approval by default.",
    inputSchema: z.object({
      repo: repoField,
      remote: z.string().optional().describe("Remote name (default 'origin')."),
      branch: z.string().optional().describe("Branch to push (default: the current branch)."),
    }),
    risk: "send",
    async run(ctx, input) {
      const cwd = await ensureRepo(resolveRepo(ctx, input.repo), ctx.signal);
      const remote = (input.remote ?? "origin").trim();
      if (!/^[A-Za-z0-9._-]+$/.test(remote)) return errorResult(`Invalid remote name: ${remote}`);
      let branch = input.branch?.trim();
      if (!branch) {
        const b = await git(["rev-parse", "--abbrev-ref", "HEAD"], cwd, { signal: ctx.signal });
        if (b.exitCode !== 0 || b.stdout.trim() === "HEAD") return errorResult("Cannot push: detached HEAD. Check out a branch first.");
        branch = b.stdout.trim();
      }
      if (branch.startsWith("-")) return errorResult(`Invalid branch name: ${branch}`);
      const r = await git(["push", "--set-upstream", "--porcelain", remote, branch], cwd, { timeoutMs: PUSH_TIMEOUT_MS, signal: ctx.signal });
      if (r.exitCode !== 0) {
        const hint = /rejected|non-fast-forward|fetch first/i.test(r.stderr + r.stdout) ? "\nThe remote has commits you do not have. Pull/rebase first — JARVIS never force-pushes." : "";
        return errorResult(describeRun(r, { label: `git push ${remote} ${branch} failed` }) + hint);
      }
      ctx.log("info", "git_push", { repo: cwd, remote, branch });
      return textResult(`Pushed ${branch} → ${remote}.\n${capText((r.stdout + "\n" + r.stderr).trim(), 3000)}`, `pushed ${branch} to ${remote}`);
    },
  });
}

export const gitConnector: Connector = {
  id: "git",
  name: "Git",
  category: "dev",
  description: "Inspect local git repositories (status, log, diff, branches), commit all changes, and push the current branch. Never rewrites history.",
  icon: "git-branch",
  requirements: [
    { key: "git", label: "git binary", kind: "binary", help: "Install Xcode Command Line Tools (`xcode-select --install`) or `brew install git`." },
    { key: "dev.defaultRepo", label: "Default repository path", kind: "setting", optional: true, placeholder: "~/jarvis", help: "Used when a tool call omits `repo`." },
  ],
  guidance:
    "git tools take a `repo` path; omit it to use the default repository. Run git_status before git_commit_all so you can tell the user what the commit will contain. git_push leaves the machine and needs approval; never attempt to force-push or rewrite history — tell the user when a push is rejected.",
  status(ctx: ConnectorContext) {
    const s = binaryStatus("git", "git", "Install the Xcode Command Line Tools.");
    if (s.state !== "ready") return s;
    const def = settingString(ctx, "dev.defaultRepo");
    if (def) {
      const dir = expandHome(def);
      if (!existsSync(dir)) return { state: "ready", detail: `git ready; default repo ${dir} does not exist — tools need an explicit \`repo\`` };
      return { state: "ready", detail: `git ready; default repo ${dir}` };
    }
    return { state: "ready", detail: "git ready; no default repo set (tools need an explicit `repo`)" };
  },
  tools() {
    return [statusTool(), logTool(), diffTool(), branchesTool(), commitAllTool(), pushTool()];
  },
  async selfTest(ctx) {
    const started = Date.now();
    if (!which("git")) return { ok: false, detail: "git not on PATH", durationMs: Date.now() - started };
    const r = await runCmd(["git", "--version"], { timeoutMs: 5000 });
    const def = settingString(ctx, "dev.defaultRepo");
    let repoNote = "";
    if (def) {
      try {
        const top = await ensureRepo(resolveRepo(ctx, def));
        repoNote = `; default repo ok (${top})`;
      } catch (e) {
        repoNote = `; default repo problem: ${(e as Error).message}`;
      }
    }
    return { ok: r.exitCode === 0, detail: `${r.stdout.trim() || r.stderr.trim()}${repoNote}`, durationMs: Date.now() - started };
  },
};
