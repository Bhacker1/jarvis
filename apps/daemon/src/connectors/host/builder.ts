// `builder` host connector (roadmap 6d — self-built tools): JARVIS extends
// itself by launching a Claude Code job that writes a new connector under
// packages/connectors/src/custom/<name>/, the owner approves the diff
// (approve_job), then `reload_connectors` hot-swaps the custom connectors.
import fs from "node:fs";
import path from "node:path";
import { z } from "zod/v4";
import type { Connector, Tool } from "@jarvis/core";
import type { Job } from "@jarvis/shared";
import * as repo from "../../db/repo";
import * as orch from "../../orchestrator";
import { defineTool, errorResult, jsonResult, ready, textResult } from "./_util";

export interface BuilderDeps {
  reload: () => Promise<{ registered: string[]; removed: string[]; tools: number }>;
  /** Overrides for tests. */
  repoPath?: string;
  createJob?: (req: { projectId: string; title: string; prompt: string }) => Job;
  getJob?: (id: string) => Job | null;
}

/** The JARVIS monorepo root: walk up from this file to pnpm-workspace.yaml; else the owner's path. */
export function defaultRepoPath(): string {
  if (process.env.JARVIS_REPO_PATH) return process.env.JARVIS_REPO_PATH;
  let dir = import.meta.dir;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return "/Users/benimisenti/jarvis";
}

const NAME_RE = /^[a-z][a-z0-9_]{1,40}$/;

const BuildInput = z.object({
  name: z.string().regex(NAME_RE).describe("snake_case connector id, e.g. 'stripe_balance'. Becomes packages/connectors/src/custom/<name>/."),
  description: z.string().min(5).max(300).describe("One line: what the connector is for."),
  spec: z.string().min(20).max(8000).describe("What it should do: each tool with inputs/outputs, the APIs/keys it needs (as requirements), what is read vs written, edge cases."),
});

/** The exact brief handed to Claude Code (exported for tests). */
export function buildToolPrompt(input: z.infer<typeof BuildInput>): string {
  const dir = `packages/connectors/src/custom/${input.name}`;
  return [
    `Create a new JARVIS connector "${input.name}" — ${input.description}`,
    "",
    "SPEC:",
    input.spec,
    "",
    "REQUIREMENTS (follow exactly):",
    `1. Create ${dir}/index.ts exporting \`export const ${camel(input.name)}Connector: Connector\` that implements the Connector interface from packages/core/src/types.ts (id "${input.name}", name, category, description, requirements[], status(ctx), tools(ctx), selfTest(ctx)). Import types from "@jarvis/core" and \`z\` from "zod/v4". Use the helpers in packages/connectors/src/_util for tool results (look at packages/connectors/src/web/weather.ts as the reference shape).`,
    "2. Every tool: zod/v4 inputSchema with .describe() on each field; risk per docs/MK2-SPEC.md §2 (read = no side effects, write = reversible change, send = leaves the machine / messages people, destructive = irreversible, shell = code execution). Never under-declare risk.",
    "3. API keys/URLs are ConnectorRequirements read via ctx.getSecret / ctx.getSetting — never hard-code credentials. status() returns needs_setup (with `missing`) until they are configured; selfTest() is cheap and side-effect free.",
    `4. Add bun tests in ${dir}/__tests__/${input.name}.test.ts (schema validation, status needs_setup without keys, one happy path with a fake fetch).`,
    `5. Append the connector to the \`customConnectors\` array in packages/connectors/src/custom/index.ts (import it at the top). Do NOT edit any other existing file.`,
    "6. Run `cd packages/connectors && bun test src/custom` and `NODE_OPTIONS=--max-old-space-size=2048 npx tsc --noEmit -p packages/connectors/tsconfig.json` from the repo root; fix until both are green.",
    "7. Do not commit. Finish with a 5-line summary: files, tools (name + risk), requirements, test/typecheck result.",
  ].join("\n");
}

function camel(s: string): string {
  return s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

function resolveRepoProject(repoPath: string) {
  const existing = repo.listProjects().find((p) => p.path === repoPath || path.resolve(p.path) === repoPath);
  if (existing?.registered) return existing;
  return repo.upsertProject({ name: "jarvis", path: repoPath, defaultBranch: "main" });
}

export function createBuilderConnector(deps: BuilderDeps): Connector {
  const createJob = deps.createJob ?? ((req) => orch.createJob(req));
  const getJob = deps.getJob ?? ((id) => repo.getJob(id));

  const tools: Tool[] = [
    defineTool({
      name: "build_tool",
      description:
        "Build a NEW tool/connector for JARVIS itself: launches a Claude Code job on the jarvis repo that writes packages/connectors/src/custom/<name>/ (Connector + zod schemas + tests), runs tests and typecheck. Returns the job id. The owner must review and approve the diff (approve_job) and then you call reload_connectors to make the tools live. Use when no existing connector can do what the user needs.",
      inputSchema: BuildInput,
      // Spawns an autonomous coding agent that edits this very codebase → always asks.
      risk: "send",
      run(ctx, input) {
        const repoPath = deps.repoPath ?? defaultRepoPath();
        if (!fs.existsSync(path.join(repoPath, "packages", "connectors"))) return errorResult(`jarvis repo not found at ${repoPath} (set JARVIS_REPO_PATH)`);
        if (fs.existsSync(path.join(repoPath, "packages/connectors/src/custom", input.name))) return errorResult(`a custom connector "${input.name}" already exists; pick another name or ask the owner to remove it`);
        const project = resolveRepoProject(repoPath);
        const job = createJob({ projectId: project.id, title: `build_tool: ${input.name}`, prompt: buildToolPrompt(input) });
        ctx.log("info", "build_tool job launched", { jobId: job.id, name: input.name });
        return textResult(
          `Build job ${job.id} launched for connector "${input.name}" in ${project.name} (${repoPath}). Track it with build_tool_status {jobId:"${job.id}"}. When it finishes, the OWNER must review the diff and approve it with approve_job {id:"${job.id}"} — then call reload_connectors to load the new tools without a restart.`,
          `build_tool job ${job.id} launched`,
        );
      },
    }),
    defineTool({
      name: "build_tool_status",
      description: "Status of a build_tool job: queued/running/needs_input/succeeded/failed, review state and the last lines of its transcript.",
      inputSchema: z.object({ jobId: z.string().min(1) }),
      risk: "read",
      run(_ctx, input) {
        const job = getJob(input.jobId);
        if (!job) return errorResult(`job ${input.jobId} not found`);
        const j = job as Job & { reviewState?: string; resultSummary?: string | null; error?: string | null };
        return jsonResult(
          { id: j.id, title: j.title, status: j.status, reviewState: j.reviewState ?? null, summary: j.resultSummary ?? null, error: j.error ?? null, next: j.status === "succeeded" ? "owner approves with approve_job, then reload_connectors" : undefined },
          `job ${j.status}`,
        );
      },
    }),
    defineTool({
      name: "reload_connectors",
      description: "Hot-reload the owner-built connectors from packages/connectors/src/custom (after an approved build_tool job). Unregisters the previous custom connectors and registers the new set; their tools are available immediately.",
      inputSchema: z.object({}),
      risk: "write",
      async run(ctx) {
        const res = await deps.reload();
        ctx.log("info", "custom connectors reloaded", res);
        return jsonResult(res, `${res.registered.length} custom connector(s) live`);
      },
    }),
  ];

  return {
    id: "builder",
    name: "Builder",
    category: "meta",
    description: "JARVIS extends itself: build a new connector with Claude Code, owner approves, hot-reload.",
    icon: "hammer",
    requirements: [],
    status() {
      const repoPath = deps.repoPath ?? defaultRepoPath();
      return fs.existsSync(path.join(repoPath, "packages", "connectors")) ? ready(`repo at ${repoPath}`) : { state: "needs_setup", detail: `jarvis repo not found at ${repoPath}`, missing: ["JARVIS_REPO_PATH"] };
    },
    tools() {
      return tools;
    },
    async selfTest() {
      const t0 = Date.now();
      const repoPath = deps.repoPath ?? defaultRepoPath();
      const ok = fs.existsSync(path.join(repoPath, "packages/connectors/src/custom/index.ts"));
      return { ok, detail: ok ? `custom registry present at ${repoPath}` : `custom registry missing under ${repoPath}`, durationMs: Date.now() - t0 };
    },
    guidance: "Builder: when a request needs an integration no connector offers, propose build_tool with a precise spec (tools, inputs/outputs, API + key names, read vs write). After the job succeeds the OWNER approves the diff; only then call reload_connectors.",
  };
}
