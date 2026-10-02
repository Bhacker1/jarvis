import { describe, expect, test } from "bun:test";
import { buildGrepArgs, buildRgArgs, fileTypeGlobs, groupHits, parseGrepOutput } from "../code-search";
import { parseJsonLines } from "../docker";
import { bucketFor, isValidRepoSlug, parseGhAuthAccount, shapeChecks, shapeIssue, shapeIssues, shapePr, shapePrs, shapeRepos, summariseChecks } from "../gh-shape";
import { expandHome, isSafeRef, parsePorcelainStatus } from "../git";
import { devConnectors } from "../index";
import { isValidPackageName, shapeSearchHit } from "../npm";
import { shapeDeployment } from "../vercel";

describe("gh JSON shaping", () => {
  test("repos", () => {
    const out = shapeRepos([
      { nameWithOwner: "Bhacker1/jarvis", description: "AI", url: "https://github.com/Bhacker1/jarvis", isPrivate: true, isArchived: false, defaultBranchRef: { name: "main" }, primaryLanguage: { name: "TypeScript" }, stargazerCount: 3, updatedAt: "2026-09-30T10:00:00Z" },
      { name: "x", owner: { login: "me" } },
    ]);
    expect(out[0]).toMatchObject({ nameWithOwner: "Bhacker1/jarvis", defaultBranch: "main", language: "TypeScript", stars: 3, isPrivate: true });
    expect(out[1]!.nameWithOwner).toBe("me/x");
    expect(out[1]!.defaultBranch).toBeNull();
    expect(shapeRepos(null)).toEqual([]);
  });

  test("issues list + view", () => {
    const list = shapeIssues([{ number: 7, title: "Bug", state: "OPEN", author: { login: "al" }, labels: [{ name: "bug" }], assignees: [{ login: "bo" }], comments: [{}, {}], url: "u", createdAt: "c", updatedAt: "d" }]);
    expect(list[0]).toMatchObject({ number: 7, state: "open", author: "al", labels: ["bug"], assignees: ["bo"], comments: 2 });
    expect(list[0]!.body).toBeUndefined();
    const one = shapeIssue({ number: 7, title: "Bug", body: "details", comments: [{ author: { login: "x" }, createdAt: "t", body: "a".repeat(3000) }] }, 5);
    expect(one.body).toBe("details");
    expect(one.recentComments).toHaveLength(1);
    expect(one.recentComments[0]!.body.length).toBe(2000);
  });

  test("prs with check rollup", () => {
    const prs = shapePrs([{ number: 1, title: "t", state: "MERGED", headRefName: "f", baseRefName: "main", isDraft: false, reviewDecision: "APPROVED", additions: 10, deletions: 2, changedFiles: 1, statusCheckRollup: [{ name: "ci", state: "SUCCESS" }, { name: "lint", state: "FAILURE" }] }]);
    expect(prs[0]).toMatchObject({ headRef: "f", baseRef: "main", state: "merged", reviewDecision: "APPROVED" });
    expect((prs[0] as unknown as { checksSummary: { overall: string } }).checksSummary.overall).toBe("fail");
    const pr = shapePr({ number: 1, title: "t", reviews: [{ author: { login: "r" }, state: "APPROVED", submittedAt: "s" }], comments: [] });
    expect(pr.reviews[0]).toEqual({ author: "r", state: "APPROVED", submittedAt: "s" });
  });

  test("checks + buckets", () => {
    const checks = shapeChecks([{ name: "a", state: "SUCCESS", bucket: "pass", link: "l" }, { context: "b", state: "pending" }, { name: "c", conclusion: "CANCELLED" }]);
    expect(checks.map((c) => c.bucket)).toEqual(["pass", "pending", "cancel"]);
    expect(summariseChecks(checks)).toMatchObject({ total: 3, pass: 1, pending: 1, other: 1, overall: "pending" });
    expect(summariseChecks([]).overall).toBe("none");
    expect(bucketFor("TIMED_OUT")).toBe("fail");
  });

  test("auth account + slug validation", () => {
    expect(parseGhAuthAccount("github.com\n  ✓ Logged in to github.com account Bhacker1 (keyring)")).toBe("Bhacker1");
    expect(parseGhAuthAccount("✓ Logged in to github.com as octo (oauth_token)")).toBe("octo");
    expect(parseGhAuthAccount("You are not logged into any GitHub hosts")).toBeNull();
    expect(isValidRepoSlug("Bhacker1/jarvis")).toBe(true);
    expect(isValidRepoSlug("jarvis")).toBe(false);
    expect(isValidRepoSlug("a/b/c")).toBe(false);
  });
});

describe("git porcelain parsing", () => {
  test("branch, ahead/behind and file buckets", () => {
    const out = parsePorcelainStatus(["## main...origin/main [ahead 2, behind 1]", "M  staged.ts", " M unstaged.ts", "MM both.ts", "?? new.ts", "UU conflict.ts", "A  added.ts"].join("\n"));
    expect(out.branch).toBe("main");
    expect(out.upstream).toBe("origin/main");
    expect(out.ahead).toBe(2);
    expect(out.behind).toBe(1);
    expect(out.staged.map((s) => s.path)).toEqual(["staged.ts", "both.ts", "added.ts"]);
    expect(out.unstaged.map((s) => s.path)).toEqual(["unstaged.ts", "both.ts"]);
    expect(out.untracked).toEqual(["new.ts"]);
    expect(out.conflicted).toEqual(["conflict.ts"]);
  });
  test("no upstream, clean", () => {
    const out = parsePorcelainStatus("## feature\n");
    expect(out).toMatchObject({ branch: "feature", upstream: null, ahead: 0, behind: 0 });
    expect(out.staged.length + out.unstaged.length + out.untracked.length).toBe(0);
  });
  test("expandHome", () => {
    expect(expandHome("~/x").startsWith("/")).toBe(true);
    expect(expandHome("/abs")).toBe("/abs");
  });
});

describe("code_search pure helpers", () => {
  test("file type globs expand aliases", () => {
    expect(fileTypeGlobs(["ts"])).toEqual(["*.ts", "*.tsx", "*.mts", "*.cts"]);
    expect(fileTypeGlobs([".swift", "*.pine", "src/**/*.py"])).toEqual(["*.swift", "*.pine", "src/**/*.py"]);
    expect(fileTypeGlobs(undefined)).toEqual([]);
  });
  test("rg + grep argv", () => {
    const rg = buildRgArgs({ pattern: "foo", regex: false, caseSensitive: false, globs: ["*.ts"], maxResults: 10, roots: ["/a", "/b"] });
    expect(rg).toContain("--fixed-strings");
    expect(rg).toContain("--ignore-case");
    expect(rg.slice(-4)).toEqual(["foo", "--", "/a", "/b"]);
    expect(rg.join(" ")).toContain("--glob !node_modules/**");
    const grep = buildGrepArgs({ pattern: "a|b", regex: true, caseSensitive: true, globs: ["*.ts"], roots: ["/a"] });
    expect(grep).toContain("-E");
    expect(grep).not.toContain("-i");
    expect(grep).toContain("--include=*.ts");
  });
  test("parse + group output", () => {
    const { hits, truncated } = parseGrepOutput("/a/src/x.ts:10:const a = 1\n/a/src/x.ts:20:const b = 2\n/b/y.ts:3:hello\nmalformed line\n", 2);
    expect(hits).toHaveLength(2);
    expect(truncated).toBe(true);
    const grouped = groupHits(hits, ["/a", "/b"]);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]).toMatchObject({ root: "a", file: "src/x.ts" });
    expect(grouped[0]!.matches.map((m) => m.line)).toEqual([10, 20]);
  });
  test("file paths containing colons", () => {
    const { hits } = parseGrepOutput("/a/we:ird.ts:5:x:y:z", 10);
    expect(hits[0]).toEqual({ file: "/a/we:ird.ts", line: 5, text: "x:y:z" });
  });
});

describe("docker / npm / vercel shaping", () => {
  test("json lines", () => {
    expect(parseJsonLines('{"ID":"abc"}\n\nnot json\n{"ID":"def"}')).toEqual([{ ID: "abc" }, { ID: "def" }]);
  });
  test("npm", () => {
    expect(isValidPackageName("@anthropic-ai/sdk")).toBe(true);
    expect(isValidPackageName("Hono")).toBe(false);
    expect(shapeSearchHit({ package: { name: "hono", version: "4.0.0", links: { npm: "n" }, publisher: { username: "yusukebe" } }, score: { final: 0.91234 } })).toMatchObject({ name: "hono", version: "4.0.0", publisher: "yusukebe", score: 0.912 });
  });
  test("vercel deployment", () => {
    const d = shapeDeployment({ uid: "dpl_1", url: "x.vercel.app", name: "x", readyState: "READY", target: "production", createdAt: 1700000000000, meta: { githubCommitRef: "main", githubCommitSha: "abcdef1234567890", githubCommitMessage: "fix" }, creator: { username: "beni" } });
    expect(d).toMatchObject({ id: "dpl_1", url: "https://x.vercel.app", state: "READY", branch: "main", commitSha: "abcdef1234", creator: "beni" });
  });
});

describe("dev connector catalogue", () => {
  test("ids, categories, tool names + risks", () => {
    const ids = devConnectors.map((c) => c.id);
    expect(ids).toEqual(["git", "github", "vercel", "npm", "docker", "code_search"]);
    const fakeCtx = { getSecret: () => null, getSetting: <T,>(_k: string, f: T) => f, setSetting() {}, dataDir: "/tmp", emit() {}, log() {}, setInterval: () => () => {} };
    const names = new Set<string>();
    for (const c of devConnectors) {
      expect(c.category).toBe("dev");
      for (const t of c.tools(fakeCtx)) {
        expect(/^[a-zA-Z0-9_-]{1,64}$/.test(t.name)).toBe(true);
        expect(names.has(t.name)).toBe(false);
        names.add(t.name);
        expect(t.description.length).toBeGreaterThan(30);
      }
    }
    const byName = new Map(devConnectors.flatMap((c) => c.tools(fakeCtx)).map((t) => [t.name, t.risk]));
    expect(byName.get("git_push")).toBe("send");
    expect(byName.get("git_commit_all")).toBe("write");
    expect(byName.get("github_create_issue")).toBe("send");
    expect(byName.get("github_comment")).toBe("send");
    expect(byName.get("vercel_redeploy")).toBe("send");
    expect(byName.get("docker_restart")).toBe("write");
    expect(byName.get("code_search")).toBe("read");
  });
});

describe("isSafeRef", () => {
  test("accepts refs and ranges, rejects option-like values", () => {
    for (const r of ["main", "HEAD~2", "v1.2.3", "origin/main", "main..feature", "a...b", "@{u}", "refs/heads/x"]) expect(isSafeRef(r)).toBe(true);
    for (const r of ["--output=/tmp/x", "-p", "main --output=x", "main;rm", "", "a\nb"]) expect(isSafeRef(r)).toBe(false);
  });
});
