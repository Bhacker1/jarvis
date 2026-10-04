// Registered projects: README / CLAUDE.md / package.json description plus the
// last 30 commit subjects (git log), one document per repo.
import fs from "node:fs";
import path from "node:path";
import * as repo from "../../db/repo";
import type { KnowledgeSource } from "../types";

const README_CAP = 12_000;
const COMMITS = 30;
const GIT_TIMEOUT_MS = 8_000;

async function gitLog(dir: string): Promise<string[]> {
  try {
    const proc = Bun.spawn(["git", "-C", dir, "log", `-${COMMITS}`, "--no-merges", "--date=short", "--pretty=%ad %s"], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
    });
    const timer = setTimeout(() => proc.kill(), GIT_TIMEOUT_MS);
    const out = await new Response(proc.stdout).text();
    clearTimeout(timer);
    await proc.exited;
    return out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function readIfSmall(file: string, cap: number): string | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 2_000_000) return null;
    return fs.readFileSync(file, "utf8").slice(0, cap);
  } catch {
    return null;
  }
}

function firstExisting(dir: string, names: string[]): string | null {
  for (const n of names) {
    const p = path.join(dir, n);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export async function renderRepoDoc(project: { name: string; path: string; remote?: string | null; defaultBranch?: string | null }): Promise<{ title: string; text: string; updatedAt: number } | null> {
  if (!fs.existsSync(project.path)) return null;
  const parts: string[] = [`Project: ${project.name}`, `Path: ${project.path}`];
  if (project.remote) parts.push(`Remote: ${project.remote}`);
  if (project.defaultBranch) parts.push(`Default branch: ${project.defaultBranch}`);
  const pkgPath = path.join(project.path, "package.json");
  const pkgRaw = readIfSmall(pkgPath, 200_000);
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw) as { name?: string; description?: string; version?: string };
      if (pkg.description) parts.push(`Description: ${pkg.description}`);
      if (pkg.name) parts.push(`Package: ${pkg.name}${pkg.version ? `@${pkg.version}` : ""}`);
    } catch {
      /* not JSON */
    }
  }
  const claude = firstExisting(project.path, ["CLAUDE.md", ".claude/CLAUDE.md"]);
  const claudeText = claude ? readIfSmall(claude, README_CAP) : null;
  if (claudeText?.trim()) parts.push(`\n## CLAUDE.md\n${claudeText.trim()}`);
  const readme = firstExisting(project.path, ["README.md", "README.MD", "readme.md", "README.txt", "README"]);
  const readmeText = readme ? readIfSmall(readme, README_CAP) : null;
  if (readmeText?.trim()) parts.push(`\n## README\n${readmeText.trim()}`);
  const commits = await gitLog(project.path);
  if (commits.length) parts.push(`\n## Recent commits (${commits.length})\n${commits.map((c) => `- ${c}`).join("\n")}`);
  let updatedAt = Date.now();
  try {
    updatedAt = Math.max(fs.statSync(project.path).mtimeMs, readme ? fs.statSync(readme).mtimeMs : 0);
  } catch {
    /* keep now */
  }
  return { title: `Repo: ${project.name}`, text: parts.join("\n"), updatedAt: Math.floor(updatedAt) };
}

export const reposSource: KnowledgeSource = {
  id: "repos",
  label: "Code repositories",
  cheap: false,
  status: () => {
    const n = repo.listProjects().filter((p) => p.registered).length;
    return n > 0 ? { state: "ready", detail: `${n} registered project${n === 1 ? "" : "s"}` } : { state: "unavailable", detail: "no registered projects (scan on the Code page)" };
  },
  async ingest(ctx) {
    const keep = new Set<string>();
    for (const p of repo.listProjects()) {
      if (!p.registered) continue;
      if (ctx.signal?.aborted) return;
      keep.add(p.path);
      const doc = await renderRepoDoc(p);
      if (doc) ctx.upsert({ sourceRef: p.path, ...doc });
      else ctx.remove(p.path);
    }
    for (const ref of ctx.existingRefs()) if (!keep.has(ref)) ctx.remove(ref);
  },
};
