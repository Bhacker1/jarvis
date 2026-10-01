// vercel connector — Vercel REST API (https://api.vercel.com) with the user's
// personal token (secret `vercel.token`). Optional team scope via setting
// `vercel.teamId`. Redeploy is `send` (it triggers a build on Vercel's side).
import { z } from "zod/v4";
import type { Connector, ConnectorContext, Tool, ToolContext } from "@jarvis/core";
import { bearer, clampInt, defineTool, errorResult, fmtDate, jsonResult, settingString, textResult, timedTest, webFetch } from "../_util/dev-common";

const API = "https://api.vercel.com";

export interface VercelDeploymentSummary {
  id: string;
  url: string | null;
  name: string | null;
  state: string | null;
  target: string | null;
  createdAt: string;
  readyAt: string | null;
  source: string | null;
  branch: string | null;
  commitMessage: string | null;
  commitSha: string | null;
  inspectorUrl: string | null;
  creator: string | null;
}

type Rec = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** Shape a deployment object from /v6/deployments or /v13/deployments/:id (pure). */
export function shapeDeployment(d0: unknown): VercelDeploymentSummary {
  const d = (d0 ?? {}) as Rec;
  const meta = (d.meta ?? {}) as Rec;
  const creator = (d.creator ?? {}) as Rec;
  const url = str(d.url);
  return {
    id: str(d.uid) ?? str(d.id) ?? "",
    url: url ? (url.startsWith("http") ? url : `https://${url}`) : null,
    name: str(d.name),
    state: str(d.readyState) ?? str(d.state),
    target: str(d.target),
    createdAt: fmtDate(d.createdAt ?? d.created),
    readyAt: d.ready ? fmtDate(d.ready) : null,
    source: str(d.source),
    branch: str(meta.githubCommitRef) ?? str(meta.gitlabCommitRef) ?? str(meta.bitbucketCommitRef),
    commitMessage: str(meta.githubCommitMessage) ?? str(meta.gitlabCommitMessage) ?? str(meta.bitbucketCommitMessage),
    commitSha: (str(meta.githubCommitSha) ?? str(meta.gitlabCommitSha) ?? str(meta.bitbucketCommitSha))?.slice(0, 10) ?? null,
    inspectorUrl: str(d.inspectorUrl),
    creator: str(creator.username) ?? str(creator.email),
  };
}

class VercelApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "VercelApiError";
  }
}

async function vercelRequest<T = unknown>(ctx: Pick<ToolContext, "getSecret" | "getSetting" | "signal">, path: string, opts: { method?: string; body?: unknown; query?: Record<string, string | undefined> } = {}): Promise<T> {
  const token = ctx.getSecret("vercel.token");
  if (!token) throw new Error("Vercel token missing — paste a token from https://vercel.com/account/tokens into secret `vercel.token`.");
  const url = new URL(API + path);
  const teamId = settingString(ctx as never, "vercel.teamId");
  if (teamId) url.searchParams.set("teamId", teamId);
  for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, v);
  const res = await webFetch(url.toString(), {
    method: opts.method ?? "GET",
    headers: bearer(token, opts.body !== undefined ? { "content-type": "application/json", accept: "application/json" } : { accept: "application/json" }),
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    timeoutMs: 20_000,
    signal: ctx.signal,
  });
  let json: unknown = null;
  try {
    json = res.text ? JSON.parse(res.text) : null;
  } catch {
    /* non-JSON */
  }
  if (!res.ok) {
    const err = ((json as Rec | null)?.error ?? {}) as Rec;
    const msg = typeof err.message === "string" ? err.message : res.text.slice(0, 200);
    if (res.status === 401 || res.status === 403) throw new VercelApiError(res.status, `Vercel rejected the token (HTTP ${res.status}): ${msg}. Check secret \`vercel.token\` and setting \`vercel.teamId\`.`);
    if (res.status === 404) throw new VercelApiError(404, `Vercel: not found — ${msg}`);
    if (res.status === 429) throw new VercelApiError(429, "Vercel rate limit hit; try again in a minute.");
    throw new VercelApiError(res.status, `Vercel API HTTP ${res.status}: ${msg}`);
  }
  return json as T;
}

function listProjectsTool(): Tool {
  return defineTool({
    name: "vercel_list_projects",
    description: "List Vercel projects in the account (or team from setting `vercel.teamId`): name, framework, linked git repo, production domain and latest production deployment state. Read-only.",
    inputSchema: z.object({
      search: z.string().optional().describe("Filter projects by name substring."),
      limit: z.number().int().min(1).max(100).optional().describe("Max projects (default 50)."),
    }),
    risk: "read",
    async run(ctx, input) {
      const json = await vercelRequest<{ projects?: Rec[] }>(ctx, "/v9/projects", { query: { search: input.search, limit: String(clampInt(input.limit, 50, 1, 100)) } });
      const projects = (json.projects ?? []).map((p) => {
        const link = (p.link ?? {}) as Rec;
        const latest = Array.isArray(p.latestDeployments) && p.latestDeployments.length ? shapeDeployment(p.latestDeployments[0]) : null;
        const targets = (p.targets ?? {}) as Rec;
        const prod = targets.production ? shapeDeployment(targets.production) : null;
        return {
          id: str(p.id),
          name: str(p.name),
          framework: str(p.framework),
          repo: link.type ? `${String(link.type)}:${String(link.org ?? link.projectNamespace ?? "")}/${String(link.repo ?? link.projectName ?? "")}` : null,
          productionBranch: str(link.productionBranch),
          updatedAt: fmtDate(p.updatedAt),
          production: prod ? { state: prod.state, url: prod.url, createdAt: prod.createdAt } : null,
          latest: latest ? { state: latest.state, url: latest.url, target: latest.target, createdAt: latest.createdAt } : null,
        };
      });
      return jsonResult({ projects }, `${projects.length} project(s)`);
    },
  });
}

function listDeploymentsTool(): Tool {
  return defineTool({
    name: "vercel_list_deployments",
    description: "List recent deployments (newest first), optionally for one project and/or only production: id, URL, state (BUILDING/READY/ERROR/CANCELED), target, branch and commit. Read-only.",
    inputSchema: z.object({
      project: z.string().optional().describe("Project name or id to filter by."),
      target: z.enum(["production", "preview"]).optional().describe("Only this target."),
      state: z.string().optional().describe("Comma-separated states to include, e.g. 'ERROR,BUILDING'."),
      limit: z.number().int().min(1).max(100).optional().describe("Max deployments (default 20)."),
    }),
    risk: "read",
    async run(ctx, input) {
      const json = await vercelRequest<{ deployments?: Rec[] }>(ctx, "/v6/deployments", {
        query: { projectId: input.project, target: input.target, state: input.state?.toUpperCase(), limit: String(clampInt(input.limit, 20, 1, 100)) },
      });
      const deployments = (json.deployments ?? []).map(shapeDeployment);
      return jsonResult({ deployments }, `${deployments.length} deployment(s)`);
    },
  });
}

function deploymentStatusTool(): Tool {
  return defineTool({
    name: "vercel_deployment_status",
    description: "Get one deployment by id or URL (e.g. 'my-app-abc123.vercel.app'): state, target, branch, commit, aliases, inspector link and — when it failed — the build error message. Read-only.",
    inputSchema: z.object({
      deployment: z.string().min(1).describe("Deployment id (dpl_…) or its hostname/URL."),
      includeBuildLogs: z.boolean().optional().describe("Also fetch the last build events (slower)."),
    }),
    risk: "read",
    async run(ctx, input) {
      const key = input.deployment.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      const d = await vercelRequest<Rec>(ctx, `/v13/deployments/${encodeURIComponent(key)}`);
      const summary = shapeDeployment(d);
      const aliases = Array.isArray(d.alias) ? (d.alias as string[]).slice(0, 10) : [];
      const errorMessage = typeof d.errorMessage === "string" ? d.errorMessage : null;
      let buildLogs: string | undefined;
      if (input.includeBuildLogs) {
        try {
          const events = await vercelRequest<unknown>(ctx, `/v3/deployments/${encodeURIComponent(summary.id || key)}/events`, { query: { limit: "200", direction: "backward" } });
          if (Array.isArray(events)) {
            buildLogs = events
              .map((e) => {
                const r = e as Rec;
                const p = (r.payload ?? {}) as Rec;
                return typeof p.text === "string" ? p.text : typeof r.text === "string" ? r.text : "";
              })
              .filter(Boolean)
              .slice(-80)
              .join("\n")
              .slice(-8000);
          }
        } catch (e) {
          buildLogs = `(build logs unavailable: ${(e as Error).message})`;
        }
      }
      return jsonResult({ ...summary, aliases, errorMessage, projectId: str(d.projectId), ...(buildLogs !== undefined ? { buildLogs } : {}) }, `${summary.name ?? key}: ${summary.state ?? "unknown"}`);
    },
  });
}

function redeployTool(): Tool {
  return defineTool({
    name: "vercel_redeploy",
    description:
      "Trigger a new deployment that rebuilds an existing one (same commit/source), e.g. to retry a failed build or refresh a production deployment. Starts a build on Vercel and can change what is live, so it requires approval. Returns the new deployment id and URL.",
    inputSchema: z.object({
      deployment: z.string().min(1).describe("Id or hostname of the deployment to redeploy."),
      target: z.enum(["production", "preview"]).optional().describe("Override the target; default keeps the original deployment's target."),
    }),
    risk: "send",
    async run(ctx, input) {
      const key = input.deployment.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      const src = await vercelRequest<Rec>(ctx, `/v13/deployments/${encodeURIComponent(key)}`);
      const id = str(src.uid) ?? str(src.id);
      const name = str(src.name);
      if (!id || !name) return errorResult(`Could not resolve deployment "${input.deployment}".`);
      const target = input.target ?? str(src.target) ?? undefined;
      const body: Rec = { name, deploymentId: id };
      if (target) body.target = target;
      const created = await vercelRequest<Rec>(ctx, "/v13/deployments", { method: "POST", body, query: { forceNew: "1" } });
      const out = shapeDeployment(created);
      ctx.log("info", "vercel_redeploy", { from: id, to: out.id, target: target ?? null });
      return textResult(`Redeploy started for ${name}${target ? ` (${target})` : ""}: ${out.id}\n${out.url ?? ""}\n${out.inspectorUrl ?? ""}`.trim(), `redeploy ${out.id} ${out.state ?? ""}`.trim());
    },
  });
}

export const vercelConnector: Connector = {
  id: "vercel",
  name: "Vercel",
  category: "dev",
  description: "Vercel projects and deployments via the REST API: list projects, list/inspect deployments (incl. build errors), and redeploy (approval required).",
  icon: "triangle",
  requirements: [
    { key: "vercel.token", label: "Vercel API token", kind: "secret", help: "Create one at https://vercel.com/account/tokens (scope: your account or the team).", placeholder: "vercel_…" },
    { key: "vercel.teamId", label: "Team id (optional)", kind: "setting", optional: true, help: "team_… id when projects live in a team rather than the personal account.", placeholder: "team_…" },
  ],
  guidance: "Deployment states: BUILDING, READY, ERROR, CANCELED, QUEUED. For 'why did the deploy fail?' call vercel_deployment_status with includeBuildLogs:true. vercel_redeploy changes what is live — confirm the target with the user.",
  status(ctx: ConnectorContext) {
    if (!ctx.getSecret("vercel.token")) return { state: "needs_setup", detail: "Missing secret `vercel.token` — create a token at https://vercel.com/account/tokens.", missing: ["vercel.token"] };
    return { state: "ready", detail: `token present${settingString(ctx, "vercel.teamId") ? ` (team ${settingString(ctx, "vercel.teamId")})` : ""}` };
  },
  tools() {
    return [listProjectsTool(), listDeploymentsTool(), deploymentStatusTool(), redeployTool()];
  },
  selfTest(ctx) {
    return timedTest(async () => {
      const me = await vercelRequest<{ user?: Rec }>(ctx, "/v2/user");
      const u = me.user ?? {};
      return `authenticated as ${String(u.username ?? u.email ?? "unknown")}`;
    });
  },
};
