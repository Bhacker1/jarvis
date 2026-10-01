// shortcuts connector — Apple Shortcuts via the `shortcuts` CLI.
import { z } from "zod/v4";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Connector } from "@jarvis/core";
import { capText, runCmd } from "../../_util/sys-exec";
import { defineTool, errorResult, textResult } from "../../_util/sys-result";
import { macStatus } from "../../_util/sys-apple";

const ListInput = z.object({
  folder: z.string().optional().describe("Only shortcuts in this Shortcuts folder."),
  filter: z.string().optional().describe("Case-insensitive substring to filter shortcut names."),
});

const RunInput = z.object({
  name: z.string().min(1).describe("Exact shortcut name as shown in the Shortcuts app (use list_shortcuts to find it)."),
  input: z.string().max(200_000).optional().describe("Optional text passed to the shortcut as its input."),
  timeoutSec: z.number().int().min(1).max(600).default(120).describe("Give up after this many seconds (default 120). Shortcuts with dialogs block until answered on the Mac."),
});

export const shortcutsConnector: Connector = {
  id: "shortcuts",
  name: "Shortcuts",
  category: "system",
  description: "List and run the user's Apple Shortcuts (including HomeKit scenes and anything they automated) with optional text input.",
  icon: "workflow",
  requirements: [],
  guidance: "Shortcuts are the user's own automations — running one can do anything they built it to do (send messages, control the home), so run_shortcut asks for approval. list_shortcuts first to get exact names. Pass data via `input`; the shortcut's output text comes back.",
  status: () => macStatus(["shortcuts"], "Ready (shortcuts CLI). Shortcuts needing on-screen interaction will block until answered."),
  tools: () => [
    defineTool({
      name: "list_shortcuts",
      description: "List the names of all Shortcuts available on this Mac (optionally within a folder or filtered by substring). Use before run_shortcut to get the exact name.",
      inputSchema: ListInput,
      risk: "read",
      async run(_ctx, input) {
        const argv = ["shortcuts", "list"];
        if (input.folder) argv.push("--folder-name", input.folder);
        const r = await runCmd(argv, { timeoutMs: 20_000 });
        if (r.exitCode !== 0) return errorResult(`shortcuts list failed: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
        let names = r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
        if (input.filter) {
          const f = input.filter.toLowerCase();
          names = names.filter((n) => n.toLowerCase().includes(f));
        }
        if (!names.length) return textResult(input.filter ? `No shortcuts matching "${input.filter}".` : "No shortcuts found.", "0 shortcuts");
        return textResult(`${names.length} shortcut${names.length === 1 ? "" : "s"}:\n${names.map((n) => `• ${n}`).join("\n")}`, `${names.length} shortcuts`);
      },
    }),
    defineTool({
      name: "run_shortcut",
      description: "Run a named Apple Shortcut, optionally feeding it text input, and return its text output. Runs whatever the user built into the shortcut (may message people, control HomeKit, etc.), so it requires approval.",
      inputSchema: RunInput,
      risk: "write",
      async run(ctx, input) {
        const dir = mkdtempSync(join(tmpdir(), "jarvis-shortcut-"));
        const outPath = join(dir, "out.txt");
        try {
          const argv = ["shortcuts", "run", input.name, "--output-path", outPath];
          if (input.input !== undefined) argv.push("--input-path", "-");
          ctx.log("info", "run_shortcut", { name: input.name, hasInput: input.input !== undefined });
          const r = await runCmd(argv, { timeoutMs: input.timeoutSec * 1000, stdin: input.input, signal: ctx.signal });
          if (r.timedOut) return errorResult(`Shortcut "${input.name}" did not finish within ${input.timeoutSec}s (it may be waiting for input on the Mac).`);
          if (r.exitCode !== 0) {
            const err = r.stderr.trim();
            if (/not found|No shortcut/i.test(err)) return errorResult(`No shortcut named "${input.name}". Use list_shortcuts for exact names.`);
            return errorResult(`Shortcut failed (exit ${r.exitCode}): ${err || "no details"}`);
          }
          let output = "";
          try {
            const f = Bun.file(outPath);
            if (await f.exists()) output = await f.text();
          } catch {
            output = "";
          }
          if (!output.trim()) output = r.stdout.trim();
          return textResult(output.trim() ? `Shortcut "${input.name}" finished. Output:\n${capText(output, 20_000)}` : `Shortcut "${input.name}" finished (no text output).`, `ran shortcut ${input.name}`);
        } finally {
          try {
            rmSync(dir, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }
      },
    }),
  ],
  async selfTest() {
    const t0 = Date.now();
    const r = await runCmd(["shortcuts", "list"], { timeoutMs: 15_000 });
    const n = r.stdout.split("\n").filter((s) => s.trim()).length;
    return { ok: r.exitCode === 0, detail: r.exitCode === 0 ? `${n} shortcuts available.` : r.stderr.trim() || `exit ${r.exitCode}`, durationMs: Date.now() - t0 };
  },
};
