// finder connector — reveal in Finder, move to Trash (recoverable delete).
import { z } from "zod/v4";
import { existsSync } from "node:fs";
import type { Connector } from "@jarvis/core";
import { asString, runOsa } from "../../_util/sys-osa";
import { expandPath, isProtectedPath, isSensitiveUserPath, tildify } from "../../_util/sys-paths";
import { appleAppSelfTest, appleAppStatus, automationRequirement } from "../../_util/sys-apple";
import { defineTool, errorResult, textResult } from "../../_util/sys-result";

const RevealInput = z.object({ path: z.string().min(1).describe("File or folder to show selected in a Finder window. ~ ok.") });
const TrashInput = z.object({ paths: z.array(z.string().min(1)).min(1).max(100).describe("Files/folders to move to the Trash (recoverable). ~ ok.") });

export function buildRevealScript(p: string): string {
  return `tell application "Finder"\n  reveal (POSIX file ${asString(p)} as alias)\n  activate\n  return "revealed"\nend tell`;
}

export function buildTrashScript(paths: string[]): string {
  const items = paths.map((p) => `POSIX file ${asString(p)} as alias`).join(", ");
  return `tell application "Finder"\n  delete {${items}}\n  return "trashed"\nend tell`;
}

export const finderConnector: Connector = {
  id: "finder",
  name: "Finder",
  category: "apple",
  description: "Finder: reveal a file in a window, or move files to the Trash (recoverable).",
  icon: "folder-open",
  requirements: [automationRequirement("Finder")],
  guidance: "finder_move_to_trash is the safe way to delete (the user can restore from Trash); prefer it over delete_path. finder_reveal is for 'show me where that file is'.",
  status: () => appleAppStatus("Finder"),
  tools: () => [
    defineTool({
      name: "finder_reveal",
      description: "Open a Finder window with the given file or folder selected and bring Finder to the front.",
      inputSchema: RevealInput,
      risk: "write",
      async run(ctx, input) {
        const p = expandPath(input.path);
        if (!existsSync(p)) return errorResult(`No such path: ${tildify(p)}`);
        const r = await runOsa(buildRevealScript(p), { app: "Finder", timeoutMs: 20_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Finder error: ${r.error}`);
        return textResult(`Revealed ${tildify(p)} in Finder.`, `revealed ${tildify(p)}`);
      },
    }),
    defineTool({
      name: "finder_move_to_trash",
      description: "Move one or more files/folders to the Trash via Finder (recoverable, unlike delete_path). Refuses system paths and the home folder. Requires approval.",
      inputSchema: TrashInput,
      risk: "destructive",
      async run(ctx, input) {
        const paths = input.paths.map((p) => expandPath(p));
        for (const p of paths) {
          if (isProtectedPath(p) || isSensitiveUserPath(p, { dataDir: ctx.dataDir })) return errorResult(`Refusing to trash a protected path: ${p}`);
          if (!existsSync(p)) return errorResult(`No such path: ${tildify(p)}`);
        }
        ctx.log("warn", "finder_move_to_trash", { count: paths.length });
        const r = await runOsa(buildTrashScript(paths), { app: "Finder", timeoutMs: 60_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Finder error: ${r.error}`);
        return textResult(`Moved to Trash:\n${paths.map((p) => tildify(p)).join("\n")}`, `trashed ${paths.length} item(s)`);
      },
    }),
  ],
  selfTest: () => appleAppSelfTest("Finder"),
};
