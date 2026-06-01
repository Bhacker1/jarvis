import fs from "node:fs";
import path from "node:path";
import { HOME } from "../config";
import { git } from "./git";
import { upsertProject } from "../db/repo";
import type { Project } from "@jarvis/shared";

// Directory names we never descend into when discovering git repos.
const SKIP = new Set([
  "node_modules", "Library", ".Trash", "Applications", "dist", "out", ".next",
  "venv", "__pycache__", ".gradle", "target", "vendor", "Pictures", "Movies",
  "Music", "Public",
]);

/** Walk the home dir (bounded depth) for git repositories. */
export async function scanProjects(root = HOME, maxDepth = 3): Promise<Project[]> {
  const found: string[] = [];

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // A nested directory containing .git is a repo root — record it and stop
    // descending. We never record `root` itself (the home dir here is its own
    // git repo) and always descend from it so real sub-projects are found.
    if (depth > 0 && entries.some((e) => e.name === ".git")) {
      found.push(dir);
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name.startsWith(".")) continue; // skip hidden (~/.cache etc.)
      if (SKIP.has(e.name)) continue;
      walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(root, 0);

  const results: Project[] = [];
  for (const dir of found) {
    const name = path.basename(dir);
    const branch = (await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim() || null;
    const remote = (await git(dir, ["remote", "get-url", "origin"])).stdout.trim() || null;
    results.push(upsertProject({ name, path: dir, defaultBranch: branch, remote }));
  }
  return results;
}
