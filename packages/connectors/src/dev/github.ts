// github connector — everything goes through the `gh` CLI (already logged in as
// the user) with `--json`, so no token handling happens here. Read tools are
// `read`; create_issue and comment post content to GitHub → `send`.
import { z } from "zod/v4";
import type { Connector, ConnectorContext, Tool, ToolContext } from "@jarvis/core";
import { capList, clampInt, defineTool, describeRun, errorResult, jsonResult, parseJsonSafe, runCmd, settingString, textResult, which } from "../_util/dev-common";
import { isValidRepoSlug, parseGhAuthAccount, shapeChecks, shapeIssue, shapeIssues, shapePr, shapePrs, shapeRepos, summariseChecks } from "./gh-shape";

const GH_TIMEOUT_MS = 45_000;

const REPO_FIELDS = "nameWithOwner,description,url,isPrivate,isArchived,defaultBranchRef,primaryLanguage,stargazerCount,updatedAt";
const ISSUE_LIST_FIELDS = "number,title,state,author,labels,assignees,comments,url,createdAt,updatedAt";
const ISSUE_VIEW_FIELDS = `${ISSUE_LIST_FIELDS},body`;
const PR_LIST_FIELDS = `${ISSUE_LIST_FIELDS},headRefName,baseRefName,isDraft,reviewDecision,additions,deletions,changedFiles`;
const PR_VIEW_FIELDS = `${PR_LIST_FIELDS},body,mergeable,reviews,statusCheckRollup`;

async function gh(args: string[], opts: { signal?: AbortSignal; cwd?: string } = {}) {
  return runCmd(["gh", ...args], { timeoutMs: GH_TIMEOUT_MS, signal: opts.signal, cwd: opts.cwd, env: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", GH_PAGER: "cat" } });
}

/** Run gh and parse its JSON stdout; throws a readable error on failure. */
async function ghJson<T = unknown>(args: string[], signal?: AbortSignal): Promise<T> {
  const r = await gh(args, { signal });
  if (r.exitCode !== 0) {
    const err = (r.stderr || r.stdout).trim();
    if (/not logged in|authentication|gh auth login/i.test(err)) throw new Error(`gh is not authenticated: ${err.split("\n")[0]}. Run \`gh auth login\` in a terminal.`);
    if (/could not resolve|not found|HTTP 404/i.test(err)) throw new Error(`GitHub resource not found: ${err.split("\n")[0]}`);
    throw new Error(describeRun(r, { label: `gh ${args.slice(0, 2).join(" ")} failed`, max: 3000 }));
  }
  const json = parseJsonSafe<T>(r.stdout);
  if (json === undefined) throw new Error(`gh returned non-JSON output: ${r.stdout.slice(0, 300)}`);
  return json;
}

function repoArgs(ctx: Pick<ToolContext, "getSetting">, repo?: string): string[] {
  const slug = repo?.trim() || settingString(ctx as never, "dev.defaultGithubRepo");
  if (!slug) return [];
  if (!isValidRepoSlug(slug)) throw new Error(`Invalid repository "${slug}" — expected OWNER/REPO.`);
  return ["-R", slug];
}

const repoField = z.string().optional().describe("Repository as OWNER/REPO (e.g. 'Bhacker1/jarvis'). Omit to use setting `dev.defaultGithubRepo` or the repo of the current directory.");

function listReposTool(): Tool {
  return defineTool({
    name: "github_list_repos",
    description: "List GitHub repositories owned by the logged-in user (or by `owner`), newest-updated first: name, description, visibility, default branch, language, stars. Read-only.",
    inputSchema: z.object({
      owner: z.string().optional().describe("User or org to list; defaults to the logged-in account."),
      limit: z.number().int().min(1).max(100).optional().describe("Max repos (default 30)."),
      includeArchived: z.boolean().optional().describe("Include archived repos (default false)."),
    }),
    risk: "read",
    async run(ctx, input) {
      const args = ["repo", "list"];
      if (input.owner) {
        if (!/^[A-Za-z0-9-]+$/.test(input.owner)) return errorResult(`Invalid owner "${input.owner}".`);
        args.push(input.owner);
      }
      args.push("--limit", String(clampInt(input.limit, 30, 1, 100)), "--json", REPO_FIELDS);
      if (!input.includeArchived) args.push("--no-archived");
      const repos = shapeRepos(await ghJson(args, ctx.signal));
      return jsonResult({ repos }, `${repos.length} repo(s)`);
    },
  });
}

function listIssuesTool(): Tool {
  return defineTool({
    name: "github_list_issues",
    description: "List issues of a repository (open by default) with number, title, state, author, labels, assignees and comment count. Supports GitHub search syntax via `search`. Read-only.",
    inputSchema: z.object({
      repo: repoField,
      state: z.enum(["open", "closed", "all"]).optional().describe("Issue state filter (default open)."),
      label: z.string().optional().describe("Only issues with this label."),
      assignee: z.string().optional().describe("Only issues assigned to this login ('@me' for yourself)."),
      search: z.string().optional().describe("GitHub search query, e.g. 'is:open label:bug sort:updated'."),
      limit: z.number().int().min(1).max(100).optional().describe("Max issues (default 30)."),
    }),
    risk: "read",
    async run(ctx, input) {
      const args = ["issue", "list", ...repoArgs(ctx, input.repo), "--state", input.state ?? "open", "--limit", String(clampInt(input.limit, 30, 1, 100)), "--json", ISSUE_LIST_FIELDS];
      if (input.label) args.push("--label", input.label);
      if (input.assignee) args.push("--assignee", input.assignee);
      if (input.search) args.push("--search", input.search);
      const issues = shapeIssues(await ghJson(args, ctx.signal));
      return jsonResult({ issues }, `${issues.length} issue(s)`);
    },
  });
}

function getIssueTool(): Tool {
  return defineTool({
    name: "github_get_issue",
    description: "Get one issue in full: body, labels, assignees and the most recent comments. Read-only.",
    inputSchema: z.object({
      repo: repoField,
      number: z.number().int().positive().describe("Issue number."),
      maxComments: z.number().int().min(0).max(50).optional().describe("How many of the latest comments to include (default 10)."),
    }),
    risk: "read",
    async run(ctx, input) {
      const args = ["issue", "view", String(input.number), ...repoArgs(ctx, input.repo), "--json", `${ISSUE_VIEW_FIELDS}`];
      const issue = shapeIssue(await ghJson(args, ctx.signal), clampInt(input.maxComments, 10, 0, 50));
      return jsonResult(issue, `#${issue.number} ${issue.title}`);
    },
  });
}

function listPrsTool(): Tool {
  return defineTool({
    name: "github_list_prs",
    description: "List pull requests of a repository (open by default): number, title, author, head/base branches, draft state, review decision, size. Read-only.",
    inputSchema: z.object({
      repo: repoField,
      state: z.enum(["open", "closed", "merged", "all"]).optional().describe("PR state filter (default open)."),
      author: z.string().optional().describe("Only PRs by this login ('@me' for yourself)."),
      base: z.string().optional().describe("Only PRs targeting this base branch."),
      search: z.string().optional().describe("GitHub search query."),
      limit: z.number().int().min(1).max(100).optional().describe("Max PRs (default 30)."),
    }),
    risk: "read",
    async run(ctx, input) {
      const args = ["pr", "list", ...repoArgs(ctx, input.repo), "--state", input.state ?? "open", "--limit", String(clampInt(input.limit, 30, 1, 100)), "--json", PR_LIST_FIELDS];
      if (input.author) args.push("--author", input.author);
      if (input.base) args.push("--base", input.base);
      if (input.search) args.push("--search", input.search);
      const prs = shapePrs(await ghJson(args, ctx.signal));
      return jsonResult({ prs }, `${prs.length} PR(s)`);
    },
  });
}

function getPrTool(): Tool {
  return defineTool({
    name: "github_get_pr",
    description: "Get one pull request in full: body, branches, mergeability, review decision, reviews, CI check summary and recent comments. Read-only.",
    inputSchema: z.object({
      repo: repoField,
      number: z.number().int().positive().describe("Pull request number."),
      maxComments: z.number().int().min(0).max(50).optional().describe("How many of the latest comments/reviews to include (default 10)."),
    }),
    risk: "read",
    async run(ctx, input) {
      const args = ["pr", "view", String(input.number), ...repoArgs(ctx, input.repo), "--json", PR_VIEW_FIELDS];
      const pr = shapePr(await ghJson(args, ctx.signal), clampInt(input.maxComments, 10, 0, 50));
      return jsonResult(pr, `PR #${pr.number} ${pr.title}`);
    },
  });
}

function prChecksTool(): Tool {
  return defineTool({
    name: "github_pr_checks",
    description: "CI/status checks for a pull request: each check's name, state and link, plus an overall pass/fail/pending summary. Read-only.",
    inputSchema: z.object({
      repo: repoField,
      number: z.number().int().positive().describe("Pull request number."),
    }),
    risk: "read",
    async run(ctx, input) {
      const args = ["pr", "checks", String(input.number), ...repoArgs(ctx, input.repo), "--json", "name,state,bucket,link,startedAt,completedAt"];
      const r = await gh(args, { signal: ctx.signal });
      // gh exits 8 when checks are pending and 1 when some failed — still JSON.
      const json = parseJsonSafe(r.stdout);
      if (json === undefined) {
        if (/no checks reported/i.test(r.stderr + r.stdout)) return jsonResult({ checks: [], summary: summariseChecks([]) }, "no checks");
        return errorResult(describeRun(r, { label: "gh pr checks failed", max: 3000 }));
      }
      const checks = shapeChecks(json);
      const summary = summariseChecks(checks);
      return jsonResult({ checks, summary }, `${summary.overall}: ${summary.pass} pass, ${summary.fail} fail, ${summary.pending} pending`);
    },
  });
}

function createIssueTool(): Tool {
  return defineTool({
    name: "github_create_issue",
    description: "Create a new issue on GitHub with a title, markdown body and optional labels/assignees. Posts publicly to the repository, so it requires approval. Returns the issue URL.",
    inputSchema: z.object({
      repo: repoField,
      title: z.string().min(1).max(256).describe("Issue title."),
      body: z.string().max(60_000).optional().describe("Issue body in GitHub markdown."),
      labels: z.array(z.string()).max(20).optional().describe("Labels to apply (must already exist in the repo)."),
      assignees: z.array(z.string()).max(10).optional().describe("Logins to assign ('@me' for yourself)."),
    }),
    risk: "send",
    async run(ctx, input) {
      const args = ["issue", "create", ...repoArgs(ctx, input.repo), "--title", input.title, "--body", input.body ?? ""];
      for (const l of input.labels ?? []) args.push("--label", l);
      for (const a of input.assignees ?? []) args.push("--assignee", a);
      const r = await gh(args, { signal: ctx.signal });
      if (r.exitCode !== 0) return errorResult(describeRun(r, { label: "gh issue create failed", max: 3000 }));
      const url = (r.stdout.match(/https:\/\/github\.com\/\S+/) ?? [r.stdout.trim()])[0];
      ctx.log("info", "github_create_issue", { url });
      return textResult(`Created issue: ${url}`, `created ${url}`);
    },
  });
}

function commentTool(): Tool {
  return defineTool({
    name: "github_comment",
    description: "Post a markdown comment on an issue or pull request. Visible to everyone with access to the repo, so it requires approval. Returns the comment URL.",
    inputSchema: z.object({
      repo: repoField,
      number: z.number().int().positive().describe("Issue or PR number."),
      body: z.string().min(1).max(60_000).describe("Comment body in GitHub markdown."),
      kind: z.enum(["issue", "pr", "auto"]).optional().describe("Whether the number is an issue or a PR (default auto: try issue, then PR)."),
    }),
    risk: "send",
    async run(ctx, input) {
      const kinds = input.kind && input.kind !== "auto" ? [input.kind] : ["issue", "pr"];
      let last = "";
      for (const k of kinds) {
        const r = await gh([k, "comment", String(input.number), ...repoArgs(ctx, input.repo), "--body", input.body], { signal: ctx.signal });
        if (r.exitCode === 0) {
          const url = (r.stdout.match(/https:\/\/github\.com\/\S+/) ?? [r.stdout.trim()])[0];
          ctx.log("info", "github_comment", { url, kind: k });
          return textResult(`Comment posted: ${url}`, `commented on #${input.number}`);
        }
        last = describeRun(r, { label: `gh ${k} comment failed`, max: 2000 });
        // An issue number that is actually a PR makes `gh issue comment` fail; fall through to pr.
        if (!/pull request|is a pull request/i.test(r.stderr)) break;
      }
      return errorResult(last || "gh comment failed");
    },
  });
}

async function ghAuth(signal?: AbortSignal): Promise<{ ok: boolean; account: string | null; detail: string }> {
  const r = await gh(["auth", "status", "--hostname", "github.com"], { signal });
  const text = `${r.stdout}\n${r.stderr}`;
  const account = parseGhAuthAccount(text);
  if (r.exitCode === 0 && account) return { ok: true, account, detail: `gh logged in to github.com as ${account}` };
  if (r.exitCode === 0) return { ok: true, account: null, detail: "gh authenticated (account name not parsed)" };
  return { ok: false, account: null, detail: `gh is not logged in: ${(text.trim().split("\n").find((l) => l.trim()) ?? "unknown error").trim()}. Run \`gh auth login\`.` };
}

export const githubConnector: Connector = {
  id: "github",
  name: "GitHub",
  category: "dev",
  description: "Repositories, issues, pull requests and CI checks through the GitHub CLI (`gh`), using its existing login. Can create issues and comments (approval required).",
  icon: "github",
  requirements: [
    { key: "gh", label: "GitHub CLI (gh), logged in", kind: "binary", help: "`brew install gh` then `gh auth login`." },
    { key: "dev.defaultGithubRepo", label: "Default repository (OWNER/REPO)", kind: "setting", optional: true, placeholder: "Bhacker1/jarvis", help: "Used when a tool call omits `repo`." },
  ],
  guidance:
    "GitHub tools take `repo` as OWNER/REPO; omit it for the default repo. Reads are free; github_create_issue and github_comment publish text under the user's account and need approval — show the user the exact text first. Use github_pr_checks to answer 'is CI green?'.",
  async status() {
    if (!which("gh")) return { state: "needs_setup", detail: "`gh` is not on PATH. Install with `brew install gh`, then `gh auth login`.", missing: ["gh"] };
    const a = await ghAuth();
    if (!a.ok) return { state: "needs_setup", detail: a.detail, missing: ["gh"] };
    return { state: "ready", detail: a.detail };
  },
  tools(_ctx: ConnectorContext) {
    return [listReposTool(), listIssuesTool(), getIssueTool(), listPrsTool(), getPrTool(), prChecksTool(), createIssueTool(), commentTool()];
  },
  async selfTest() {
    const started = Date.now();
    if (!which("gh")) return { ok: false, detail: "gh not on PATH", durationMs: Date.now() - started };
    const a = await ghAuth();
    return { ok: a.ok, detail: a.detail, durationMs: Date.now() - started };
  },
};
