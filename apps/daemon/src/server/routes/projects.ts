import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { RegisterProjectRequest } from "@jarvis/shared";
import * as repo from "../../db/repo";
import { scanProjects } from "../../orchestrator/projects";
import { git } from "../../orchestrator/git";

const r = new Hono();

r.get("/", (c) => c.json(repo.listProjects()));

r.post("/scan", async (c) => {
  const projects = await scanProjects();
  return c.json(projects);
});

r.post("/register", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = RegisterProjectRequest.safeParse(body);
  if (!parsed.success) return c.json({ error: "path required" }, 400);
  const p = parsed.data.path.replace(/\/$/, "");
  if (!fs.existsSync(path.join(p, ".git"))) {
    return c.json({ error: "not a git repository" }, 400);
  }
  const branch = (await git(p, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim() || null;
  const remote = (await git(p, ["remote", "get-url", "origin"])).stdout.trim() || null;
  const project = repo.upsertProject({ name: path.basename(p), path: p, defaultBranch: branch, remote });
  return c.json(project, 201);
});

r.post("/:id/registered", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  repo.setProjectRegistered(c.req.param("id"), body.registered !== false);
  return c.json({ ok: true });
});

export default r;
