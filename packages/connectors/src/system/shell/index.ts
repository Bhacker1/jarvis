// shell connector — run_command (risk: shell). The policy layer decides whether a
// command is allowlisted (settings `shell.allow`); this connector only declares the
// risk and executes safely: hard timeout, output caps, minimal environment.
import { z } from "zod/v4";
import type { Connector } from "@jarvis/core";
import { baseEnv, describeRun, runCmd, which } from "../../_util/sys-exec";
import { expandPath } from "../../_util/sys-paths";
import { defineTool, errorResult, textResult } from "../../_util/sys-result";
import { macStatus } from "../../_util/sys-apple";

const SAFE_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Variables a caller may never override (hijack-prone). */
const FORBIDDEN_ENV =
  /^(PATH|HOME|SHELL|SHELLOPTS|IFS|TMPDIR|CDPATH|DYLD_.*|LD_.*|BASH_ENV|ENV|ZDOTDIR|ZSH_.*|PROMPT_COMMAND|EDITOR|VISUAL|PAGER|.*PAGER|LESS.*|MANPAGER|GIT_.*|SSH_.*|PERL.*|PYTHON.*|NODE_.*|RUBYOPT|RUBYLIB|JAVA_TOOL_OPTIONS|.*_OPTIONS|.*_OPTS|.*_CONFIG.*|.*_EXTERNAL_.*|.*_EDITOR|.*_PRELOAD|.*_PROXY|.*_LIBRARY_PATH|XDG_.*)$/i;

const MAX_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_CAP = 20_000;

const RunCommandInput = z.object({
  command: z.string().min(1).max(20_000).describe("The shell command line to run, exactly as you would type it in a terminal (pipes, globs and && are fine). Runs under /bin/zsh -c."),
  cwd: z.string().optional().describe("Working directory. Supports ~ . Defaults to the user's home directory."),
  timeoutSec: z.number().int().min(1).max(600).default(60).describe("Hard limit in seconds; the process is killed when exceeded (default 60, max 600)."),
  env: z.record(z.string(), z.string()).optional().describe("Extra environment variables for this command only. PATH/HOME/DYLD_* and similar cannot be overridden."),
  stdin: z.string().max(100_000).optional().describe("Text to feed to the command's standard input."),
});

export const shellConnector: Connector = {
  id: "shell",
  name: "Shell",
  category: "system",
  description: "Run arbitrary shell commands on this Mac (zsh). Output is capped at 20k characters; commands are killed at the timeout.",
  icon: "terminal",
  requirements: [
    {
      key: "shell.allow",
      label: "Auto-approved command patterns",
      kind: "setting",
      optional: true,
      help: "JSON array of regex sources. Commands matching any pattern run without asking, e.g. [\"^(ls|cat|git status|pwd|whoami|date|df|du|uptime)\\\\b\"]. Everything else asks for approval.",
      placeholder: '["^(ls|pwd|git status)\\\\b"]',
    },
    {
      key: "shell.shell",
      label: "Shell binary",
      kind: "setting",
      optional: true,
      help: "Defaults to /bin/zsh.",
      placeholder: "/bin/zsh",
    },
  ],
  guidance:
    "Use run_command for anything a terminal does: git, package managers, file ops not covered by the filesystem tools, inspecting the machine. Prefer the dedicated filesystem/process tools when they fit (they are lower risk and auto-approved). Keep commands non-interactive (no editors, no prompts); pass input via stdin if needed. Long output is clipped head+tail — pipe through head/tail/grep yourself when you only need part of it.",
  status: () => macStatus(["zsh"], "Ready. Commands matching settings `shell.allow` run without approval; others ask."),
  tools: () => [
    defineTool({
      name: "run_command",
      description:
        "Execute a shell command line on this Mac via /bin/zsh -c and return its stdout, stderr and exit code. Use for git, build tools, package managers, scripting, and system inspection. Non-interactive only. Output is clipped to ~20k characters (head and tail kept). Requires user approval unless the command matches the shell allowlist.",
      inputSchema: RunCommandInput,
      risk: "shell",
      async run(ctx, input) {
        const shell = ctx.getSetting<string>("shell.shell", "/bin/zsh") || "/bin/zsh";
        if (!which(shell)) return errorResult(`Shell not found: ${shell}`);
        const cwd = expandPath(input.cwd ?? "~");
        const env: Record<string, string> = {};
        if (input.env) {
          for (const [k, v] of Object.entries(input.env)) {
            if (!SAFE_ENV_NAME.test(k)) return errorResult(`Invalid environment variable name: ${k}`);
            if (FORBIDDEN_ENV.test(k)) return errorResult(`Environment variable ${k} cannot be overridden.`);
            env[k] = v;
          }
        }
        // Forward only the vars the user explicitly allowed from the daemon's environment.
        const passthrough = ctx.getSetting<string[]>("shell.envPassthrough", []);
        if (Array.isArray(passthrough)) {
          for (const name of passthrough) {
            if (typeof name === "string" && SAFE_ENV_NAME.test(name) && process.env[name] !== undefined && !(name in env)) env[name] = process.env[name]!;
          }
        }
        ctx.log("info", "run_command", { cwd, timeoutSec: input.timeoutSec, commandPreview: input.command.slice(0, 200) });
        const timeoutMs = Math.min(MAX_TIMEOUT_MS, input.timeoutSec * 1000);
        let r;
        try {
          r = await runCmd([shell, "-c", input.command], {
            cwd,
            timeoutMs,
            env: { ...baseEnv(), ...env },
            maxBytes: 2 * 1024 * 1024,
            stdin: input.stdin,
            signal: ctx.signal,
          });
        } catch (e) {
          return errorResult(`Could not start shell: ${(e as Error).message}`);
        }
        const text = describeRun(r, { max: OUTPUT_CAP });
        const failed = r.timedOut || r.exitCode !== 0;
        const summary = `${r.timedOut ? "timed out" : `exit ${r.exitCode}`} · ${input.command.slice(0, 60)}`;
        return { content: [{ type: "text", text }], isError: failed, summary };
      },
    }),
  ],
  async selfTest() {
    const t0 = Date.now();
    try {
      const r = await runCmd(["/bin/zsh", "-c", "echo ok"], { timeoutMs: 5000 });
      return { ok: r.exitCode === 0 && r.stdout.trim() === "ok", detail: r.exitCode === 0 ? "zsh runs." : `zsh exit ${r.exitCode}: ${r.stderr}`, durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
};
