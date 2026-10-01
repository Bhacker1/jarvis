// homekit_shortcuts connector — HomeKit scenes/accessories through Apple
// Shortcuts: the user creates a Shortcut per scene ("Movie night", "Lights off")
// and JARVIS runs it with `shortcuts run <name>`. Running changes the home →
// write risk. Listing is read.
//
// Setting `homekit.shortcutPrefix` (optional, e.g. "Home:") limits which Shortcuts
// are presented as scenes; setting `homekit.scenes` (string[]) can pin an explicit list.
import { z } from "zod/v4";
import type { Connector, ConnectorContext, Tool } from "@jarvis/core";
import { binaryStatus, capText, defineTool, describeRun, errorResult, jsonResult, runCmdDeadline, settingString, settingStringList, textResult, which } from "../_util/dev-common";

const LIST_TIMEOUT_MS = 15_000;
const RUN_TIMEOUT_MS = 60_000;

/** Parse `shortcuts list` output (one name per line) and apply the scene filters (pure). */
export function filterSceneNames(lines: string, opts: { prefix?: string | null; pinned?: string[] } = {}): string[] {
  const names = lines
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const pinned = (opts.pinned ?? []).map((s) => s.trim()).filter(Boolean);
  if (pinned.length) {
    const lower = new Set(pinned.map((p) => p.toLowerCase()));
    return names.filter((n) => lower.has(n.toLowerCase()));
  }
  const prefix = opts.prefix?.trim();
  if (prefix) return names.filter((n) => n.toLowerCase().startsWith(prefix.toLowerCase()));
  return names;
}

async function listShortcuts(signal?: AbortSignal): Promise<string[]> {
  const r = await runCmdDeadline(["shortcuts", "list"], { timeoutMs: LIST_TIMEOUT_MS, signal });
  if (r.timedOut) throw new Error("`shortcuts list` did not answer in time — the Shortcuts app may be showing a permission prompt; open Shortcuts once and retry.");
  if (r.exitCode !== 0) throw new Error(describeRun(r, { label: "shortcuts list failed", max: 1500 }));
  return r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
}

function listTool(): Tool {
  return defineTool({
    name: "homekit_list_scenes",
    description: "List the Apple Shortcuts that act as HomeKit scenes (filtered by setting `homekit.shortcutPrefix` or pinned by `homekit.scenes`; otherwise every Shortcut). Read-only.",
    inputSchema: z.object({ all: z.boolean().optional().describe("Ignore the scene filter and list every Shortcut on this Mac.") }),
    risk: "read",
    async run(ctx, input) {
      const all = await listShortcuts(ctx.signal);
      const scenes = input.all ? all : filterSceneNames(all.join("\n"), { prefix: settingString(ctx, "homekit.shortcutPrefix"), pinned: settingStringList(ctx, "homekit.scenes") });
      return jsonResult({ scenes, totalShortcuts: all.length }, `${scenes.length} scene(s)`);
    },
  });
}

function runTool(): Tool {
  return defineTool({
    name: "homekit_run_scene",
    description:
      "Run a HomeKit scene by executing the Apple Shortcut of that name (e.g. 'Good Night', 'Movie Mode'). Changes the state of the home's accessories. Optional text input is passed to the Shortcut. Use homekit_list_scenes to see valid names.",
    inputSchema: z.object({
      name: z.string().min(1).max(200).describe("Exact Shortcut name (case-insensitive match against the list)."),
      input: z.string().max(4000).optional().describe("Optional text passed as the Shortcut's input."),
    }),
    risk: "write",
    async run(ctx, input) {
      const all = await listShortcuts(ctx.signal);
      const name = all.find((n) => n === input.name) ?? all.find((n) => n.toLowerCase() === input.name.toLowerCase());
      if (!name) {
        const near = all.filter((n) => n.toLowerCase().includes(input.name.toLowerCase())).slice(0, 5);
        return errorResult(`No Shortcut named "${input.name}".${near.length ? ` Did you mean: ${near.join(", ")}?` : ""}`);
      }
      const r = await runCmdDeadline(["shortcuts", "run", name], { timeoutMs: RUN_TIMEOUT_MS, signal: ctx.signal, stdin: input.input ?? "" });
      if (r.timedOut) return errorResult(`Shortcut "${name}" did not finish within ${RUN_TIMEOUT_MS / 1000} s (it may be waiting for input or a permission prompt on screen).`);
      if (r.exitCode !== 0) return errorResult(describeRun(r, { label: `Shortcut "${name}" failed`, max: 2000 }));
      ctx.log("info", "homekit_run_scene", { name });
      const out = r.stdout.trim();
      return textResult(`Ran "${name}".${out ? `\n${capText(out, 2000)}` : ""}`, `ran ${name}`);
    },
  });
}

export const homekitShortcutsConnector: Connector = {
  id: "homekit_shortcuts",
  name: "HomeKit (via Shortcuts)",
  category: "home",
  description: "Run HomeKit scenes and accessory actions that the user has wrapped in Apple Shortcuts, using the `shortcuts` CLI.",
  icon: "home",
  requirements: [
    { key: "shortcuts", label: "Shortcuts CLI (macOS 12+)", kind: "binary", help: "Built into macOS at /usr/bin/shortcuts." },
    { key: "homekit.shortcutPrefix", label: "Scene Shortcut prefix (optional)", kind: "setting", optional: true, placeholder: "Home:", help: "Only Shortcuts whose names start with this are shown as scenes." },
    { key: "homekit.scenes", label: "Pinned scene names (optional)", kind: "setting", optional: true, placeholder: '["Good Night","Movie Mode"]' },
  ],
  guidance: "HomeKit has no public API on macOS, so scenes are Apple Shortcuts. If the user asks for a scene that does not exist, suggest they create a Shortcut with a 'Control Home' action and that name.",
  status(_ctx: ConnectorContext) {
    const s = binaryStatus("shortcuts", "shortcuts", "Requires macOS 12 or newer.");
    if (s.state !== "ready") return { ...s, state: "unavailable" };
    return { state: "ready", detail: "shortcuts CLI available" };
  },
  tools() {
    return [listTool(), runTool()];
  },
  async selfTest(ctx) {
    const started = Date.now();
    if (!which("shortcuts")) return { ok: false, detail: "shortcuts CLI missing", durationMs: Date.now() - started };
    try {
      const all = await listShortcuts();
      const scenes = filterSceneNames(all.join("\n"), { prefix: settingString(ctx, "homekit.shortcutPrefix"), pinned: settingStringList(ctx, "homekit.scenes") });
      return { ok: true, detail: `${all.length} Shortcut(s), ${scenes.length} scene(s)`, durationMs: Date.now() - started };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - started };
    }
  },
};
