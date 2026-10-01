// process connector — list_processes (read) and kill_process (destructive).
import { z } from "zod/v4";
import type { Connector } from "@jarvis/core";
import { runCmd } from "../../_util/sys-exec";
import { parsePs, type ProcessInfo } from "../../_util/sys-parse";
import { formatBytes } from "../../_util/sys-paths";
import { defineTool, errorResult, textResult } from "../../_util/sys-result";
import { macStatus } from "../../_util/sys-apple";

const PS_ARGV = ["ps", "-axo", "pid=,ppid=,user=,%cpu=,%mem=,rss=,etime=,command="];

const ListInput = z.object({
  sortBy: z.enum(["cpu", "mem", "pid"]).default("cpu").describe("Order: cpu (default), mem (resident memory) or pid."),
  limit: z.number().int().min(1).max(200).default(25).describe("How many processes to return (default 25)."),
  filter: z.string().optional().describe("Case-insensitive substring to match against the command line (e.g. 'Chrome', 'node')."),
  user: z.string().optional().describe("Only processes owned by this user (default: all users)."),
});

const KillInput = z
  .object({
    pid: z.number().int().positive().optional().describe("Process id to signal."),
    name: z.string().min(1).optional().describe("Alternatively, a process name / app name (case-insensitive substring of the command). Refused if it matches more than one process unless `all` is true."),
    signal: z.enum(["TERM", "KILL", "INT", "HUP", "STOP", "CONT"]).default("TERM").describe("Signal to send (default TERM = graceful quit; KILL = force)."),
    all: z.boolean().default(false).describe("With `name`, signal every matching process instead of refusing on ambiguity."),
  })
  .refine((v) => v.pid !== undefined || v.name !== undefined, { message: "Provide pid or name" });

const PROTECTED_PIDS = new Set([0, 1]);
const PROTECTED_CMDS = /(\/sbin\/launchd|\/usr\/libexec\/(WindowServer|loginwindow|runningboardd|logd|opendirectoryd|securityd|trustd|UserEventAgent)|\/System\/Library\/CoreServices\/(Finder|Dock|SystemUIServer|loginwindow))/;

async function listProcesses(): Promise<ProcessInfo[]> {
  const r = await runCmd(PS_ARGV, { timeoutMs: 15_000, maxBytes: 8 * 1024 * 1024 });
  if (r.exitCode !== 0) throw new Error(`ps failed: ${r.stderr || r.exitCode}`);
  return parsePs(r.stdout);
}

function row(p: ProcessInfo): string {
  return `${String(p.pid).padStart(6)}  ${p.cpuPercent.toFixed(1).padStart(5)}%  ${formatBytes(p.rssBytes).padStart(9)}  ${p.user.padEnd(12).slice(0, 12)}  ${p.elapsed.padStart(11)}  ${p.command.length > 110 ? p.command.slice(0, 109) + "…" : p.command}`;
}

export const processConnector: Connector = {
  id: "process",
  name: "Processes",
  category: "system",
  description: "See what is running on this Mac (by CPU or memory) and quit or force-kill processes.",
  icon: "activity",
  requirements: [],
  guidance: "list_processes first to find the pid, then kill_process. TERM asks the process to quit cleanly; use KILL only when it ignores TERM. Core macOS daemons (launchd, WindowServer, loginwindow, Finder, Dock) are refused.",
  status: () => macStatus(["ps", "kill"]),
  tools: () => [
    defineTool({
      name: "list_processes",
      description: "List running processes sorted by CPU (default) or memory, with pid, %CPU, resident memory, user, elapsed time and command. Optional substring filter on the command line. Use to find what is slowing the Mac down or to get a pid for kill_process.",
      inputSchema: ListInput,
      risk: "read",
      async run(_ctx, input) {
        let procs = await listProcesses();
        const self = process.pid;
        if (input.filter) {
          const f = input.filter.toLowerCase();
          procs = procs.filter((p) => p.command.toLowerCase().includes(f));
        }
        if (input.user) procs = procs.filter((p) => p.user === input.user);
        procs.sort((a, b) => (input.sortBy === "cpu" ? b.cpuPercent - a.cpuPercent : input.sortBy === "mem" ? b.rssBytes - a.rssBytes : a.pid - b.pid));
        const total = procs.length;
        const shown = procs.slice(0, input.limit);
        const totalCpu = procs.reduce((s, p) => s + p.cpuPercent, 0);
        const header = `${total} process${total === 1 ? "" : "es"}${input.filter ? ` matching "${input.filter}"` : ""}, total CPU ${totalCpu.toFixed(0)}% (JARVIS daemon pid ${self}). Showing ${shown.length} by ${input.sortBy}:\n   PID    %CPU        RSS  USER          ELAPSED      COMMAND`;
        return textResult([header, ...shown.map(row)].join("\n"), `${shown.length} of ${total} processes`);
      },
    }),
    defineTool({
      name: "kill_process",
      description: "Send a signal to a process by pid or by name (TERM by default; KILL forces). Quits apps and runaway processes. Refuses pid 0/1, the JARVIS daemon itself and core macOS system processes. With `name`, refuses ambiguous matches unless all=true.",
      inputSchema: KillInput,
      risk: "destructive",
      async run(ctx, input) {
        const procs = await listProcesses();
        let targets: ProcessInfo[];
        if (input.pid !== undefined) {
          const p = procs.find((x) => x.pid === input.pid);
          if (!p) return errorResult(`No process with pid ${input.pid}.`);
          targets = [p];
        } else {
          const n = input.name!.toLowerCase();
          targets = procs.filter((p) => p.command.toLowerCase().includes(n) && p.pid !== process.pid);
          // Prefer exact app bundle matches to reduce accidental hits on helper processes.
          const exact = targets.filter((p) => new RegExp(`/${escapeRe(input.name!)}(\\.app/Contents/MacOS/[^/]+)?$`, "i").test(p.command.split(" ")[0] ?? ""));
          if (exact.length) targets = exact;
          if (!targets.length) return errorResult(`No running process matches "${input.name}".`);
          if (targets.length > 1 && !input.all) {
            return errorResult(`"${input.name}" matches ${targets.length} processes; pass pid, or all=true to signal every match:\n${targets.slice(0, 15).map(row).join("\n")}`);
          }
        }
        for (const t of targets) {
          if (PROTECTED_PIDS.has(t.pid) || t.pid === process.pid || PROTECTED_CMDS.test(t.command)) return errorResult(`Refusing to signal protected process ${t.pid} (${t.command.split(" ")[0]}).`);
        }
        const r = await runCmd(["kill", `-${input.signal}`, ...targets.map((t) => String(t.pid))], { timeoutMs: 10_000 });
        ctx.log("warn", "kill_process", { signal: input.signal, pids: targets.map((t) => t.pid) });
        if (r.exitCode !== 0) return errorResult(`kill failed: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
        const names = targets.map((t) => `${t.pid} (${t.command.split(" ")[0]?.split("/").pop()})`).join(", ");
        return textResult(`Sent SIG${input.signal} to ${names}.`, `SIG${input.signal} → ${targets.length} process(es)`);
      },
    }),
  ],
  async selfTest() {
    const t0 = Date.now();
    try {
      const procs = await listProcesses();
      return { ok: procs.length > 0, detail: `${procs.length} processes visible via ps.`, durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
};

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
