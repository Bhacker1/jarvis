// docker connector — only when the `docker` CLI is on PATH and the daemon answers.
// ps/images/logs are read; restart is write (local, reversible).
import { z } from "zod/v4";
import type { Connector, Tool } from "@jarvis/core";
import { capText, clampInt, defineTool, describeRun, errorResult, jsonResult, parseJsonSafe, runCmdDeadline, textResult, which } from "../_util/dev-common";

const DOCKER_TIMEOUT_MS = 30_000;

async function docker(args: string[], signal?: AbortSignal, timeoutMs = DOCKER_TIMEOUT_MS) {
  return runCmdDeadline(["docker", ...args], { timeoutMs, signal });
}

/** Parse `--format '{{json .}}'` output: one JSON object per line (pure). */
export function parseJsonLines(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const j = parseJsonSafe<Record<string, unknown>>(t);
    if (j && typeof j === "object") out.push(j);
  }
  return out;
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/;

function psTool(): Tool {
  return defineTool({
    name: "docker_ps",
    description: "List Docker containers (running by default; `all:true` includes stopped): id, name, image, status, ports, created. Read-only.",
    inputSchema: z.object({ all: z.boolean().optional().describe("Include stopped containers.") }),
    risk: "read",
    async run(ctx, input) {
      const args = ["ps", "--no-trunc", "--format", "{{json .}}"];
      if (input.all) args.push("-a");
      const r = await docker(args, ctx.signal);
      if (r.exitCode !== 0) return errorResult(describeRun(r, { label: "docker ps failed", max: 2000 }));
      const containers = parseJsonLines(r.stdout).map((c) => ({
        id: String(c.ID ?? "").slice(0, 12),
        name: c.Names ?? c.Name,
        image: c.Image,
        status: c.Status,
        state: c.State,
        ports: c.Ports,
        created: c.CreatedAt ?? c.RunningFor,
      }));
      return jsonResult({ containers }, `${containers.length} container(s)`);
    },
  });
}

function imagesTool(): Tool {
  return defineTool({
    name: "docker_images",
    description: "List local Docker images: repository, tag, id, size, created. Read-only.",
    inputSchema: z.object({}),
    risk: "read",
    async run(ctx) {
      const r = await docker(["images", "--format", "{{json .}}"], ctx.signal);
      if (r.exitCode !== 0) return errorResult(describeRun(r, { label: "docker images failed", max: 2000 }));
      const images = parseJsonLines(r.stdout).map((i) => ({ repository: i.Repository, tag: i.Tag, id: String(i.ID ?? "").replace(/^sha256:/, "").slice(0, 12), size: i.Size, created: i.CreatedSince }));
      return jsonResult({ images }, `${images.length} image(s)`);
    },
  });
}

function logsTool(): Tool {
  return defineTool({
    name: "docker_logs",
    description: "Fetch the last N lines of a container's logs (stdout+stderr), optionally only since a duration like '10m' or '1h'. Read-only; output capped to ~20k chars.",
    inputSchema: z.object({
      container: z.string().min(1).describe("Container name or id."),
      tail: z.number().int().min(1).max(2000).optional().describe("Number of lines from the end (default 200)."),
      since: z.string().optional().describe("Only logs newer than this, e.g. '10m', '2h', or an RFC3339 timestamp."),
      timestamps: z.boolean().optional().describe("Prefix lines with timestamps."),
    }),
    risk: "read",
    async run(ctx, input) {
      if (!NAME_RE.test(input.container)) return errorResult(`Invalid container reference: ${input.container}`);
      const args = ["logs", "--tail", String(clampInt(input.tail, 200, 1, 2000))];
      if (input.since) {
        if (!/^[A-Za-z0-9:.+-]+$/.test(input.since)) return errorResult(`Invalid --since value: ${input.since}`);
        args.push("--since", input.since);
      }
      if (input.timestamps) args.push("-t");
      args.push(input.container);
      const r = await docker(args, ctx.signal);
      if (r.exitCode !== 0) return errorResult(describeRun(r, { label: `docker logs ${input.container} failed`, max: 2000 }));
      const text = `${r.stdout}${r.stderr ? `\n${r.stderr}` : ""}`.trim();
      return textResult(text || "(no log output)", `${text.split("\n").length} line(s) from ${input.container}`);
    },
  });
}

function restartTool(): Tool {
  return defineTool({
    name: "docker_restart",
    description: "Restart a container (`docker restart`). Brief downtime for that service; local and reversible. Use after a config change or when a container is unhealthy.",
    inputSchema: z.object({
      container: z.string().min(1).describe("Container name or id."),
      timeoutSec: z.number().int().min(1).max(300).optional().describe("Seconds to wait for a graceful stop before killing (default 10)."),
    }),
    risk: "write",
    async run(ctx, input) {
      if (!NAME_RE.test(input.container)) return errorResult(`Invalid container reference: ${input.container}`);
      const t = clampInt(input.timeoutSec, 10, 1, 300);
      const r = await docker(["restart", "-t", String(t), input.container], ctx.signal, (t + 30) * 1000);
      if (r.exitCode !== 0) return errorResult(describeRun(r, { label: `docker restart ${input.container} failed`, max: 2000 }));
      ctx.log("info", "docker_restart", { container: input.container });
      return textResult(`Restarted ${capText(r.stdout.trim() || input.container, 200)}.`, `restarted ${input.container}`);
    },
  });
}

async function daemonInfo(signal?: AbortSignal): Promise<{ ok: boolean; detail: string }> {
  const r = await docker(["version", "--format", "{{json .}}"], signal, 10_000);
  if (r.exitCode !== 0) {
    const err = (r.stderr || r.stdout).trim();
    if (/Cannot connect|Is the docker daemon running|connection refused/i.test(err)) return { ok: false, detail: "docker CLI found but the daemon is not running — start Docker Desktop / OrbStack / colima." };
    return { ok: false, detail: `docker version failed: ${err.split("\n")[0] ?? ""}` };
  }
  const j = parseJsonSafe<Record<string, Record<string, unknown>>>(r.stdout);
  const client = j?.Client?.Version;
  const server = j?.Server?.Version;
  if (!server) return { ok: false, detail: `docker client ${String(client ?? "?")} present but no server responded — is the daemon running?` };
  return { ok: true, detail: `docker client ${String(client)} / server ${String(server)}` };
}

export const dockerConnector: Connector = {
  id: "docker",
  name: "Docker",
  category: "dev",
  description: "Local Docker containers and images: list, read logs, restart. Available only when the `docker` CLI and daemon are present.",
  icon: "container",
  requirements: [{ key: "docker", label: "docker CLI + running daemon", kind: "binary", help: "Install Docker Desktop, OrbStack or colima and make sure the daemon is running." }],
  async status() {
    if (!which("docker")) return { state: "unavailable", detail: "`docker` is not on PATH — install Docker Desktop, OrbStack or colima to enable this connector.", missing: ["docker"] };
    const d = await daemonInfo();
    return d.ok ? { state: "ready", detail: d.detail } : { state: "error", detail: d.detail };
  },
  tools() {
    return [psTool(), imagesTool(), logsTool(), restartTool()];
  },
  async selfTest() {
    const started = Date.now();
    if (!which("docker")) return { ok: false, detail: "docker not on PATH", durationMs: Date.now() - started };
    const d = await daemonInfo();
    return { ok: d.ok, detail: d.detail, durationMs: Date.now() - started };
  },
};
