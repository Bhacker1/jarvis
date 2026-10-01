// open connector — `open` an app, URL or file (optionally with a specific app).
import { z } from "zod/v4";
import { existsSync } from "node:fs";
import type { Connector } from "@jarvis/core";
import { runCmd } from "../../_util/sys-exec";
import { appInstalled } from "../../_util/sys-osa";
import { expandPath, tildify } from "../../_util/sys-paths";
import { defineTool, errorResult, textResult } from "../../_util/sys-result";
import { macStatus } from "../../_util/sys-apple";

const Input = z.object({
  target: z.string().min(1).describe("What to open: an app name (\"Safari\", \"Visual Studio Code\"), a URL (https://…, mailto:, x-apple-… schemes) or a file/folder path (~ ok)."),
  kind: z.enum(["auto", "app", "url", "path"]).default("auto").describe("Force how `target` is interpreted; auto detects URL vs path vs app."),
  withApp: z.string().optional().describe("Open the URL/file with this specific app instead of the default (e.g. 'Google Chrome', 'TextEdit')."),
  background: z.boolean().default(false).describe("Do not bring the app to the foreground."),
  reveal: z.boolean().default(false).describe("For a path: reveal it in Finder instead of opening it."),
});

export const openConnector: Connector = {
  id: "open",
  name: "Open",
  category: "system",
  description: "Launch apps, open URLs in the default browser, and open files/folders with their default (or a chosen) app.",
  icon: "external-link",
  requirements: [],
  guidance: "open_item is the quickest way to put something in front of the user: a URL, a document, an app. Use safari_open_url when you specifically need to work with the page afterwards.",
  status: () => macStatus(["open"]),
  tools: () => [
    defineTool({
      name: "open_item",
      description: "Open an application by name, a URL in the default browser (or `withApp`), or a file/folder with its default app. Launches the app if needed and brings it forward unless background=true. Returns what was opened.",
      inputSchema: Input,
      risk: "write",
      async run(ctx, input) {
        const t = input.target.trim();
        let kind = input.kind;
        if (kind === "auto") {
          if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) || /^(mailto|tel|sms|facetime|x-apple-[a-z-]+|shortcuts|obsidian|vscode|slack|spotify|notion):/i.test(t)) kind = "url";
          else if (t.startsWith("/") || t.startsWith("~") || t.startsWith("./") || /\.[a-z0-9]{1,6}$/i.test(t) && existsSync(expandPath(t))) kind = "path";
          else if (/^[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(t)) kind = "url"; // bare domain like example.com/x
          else kind = "app";
        }
        const argv = ["open"];
        if (input.background) argv.push("-g");
        let label: string;
        if (kind === "app") {
          const path = appInstalled(t);
          if (!path) {
            // Let LaunchServices try anyway (apps elsewhere on disk), but fail clearly if it cannot.
            const r = await runCmd([...argv, "-a", t], { timeoutMs: 15_000 });
            if (r.exitCode !== 0) return errorResult(`No app named "${t}" found: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
            return textResult(`Opened ${t}.`, `opened ${t}`);
          }
          argv.push("-a", path);
          label = t;
        } else if (kind === "url") {
          const url = /^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t}`;
          if (input.withApp) argv.push("-a", input.withApp);
          argv.push(url);
          label = url;
        } else {
          const p = expandPath(t);
          if (!existsSync(p)) return errorResult(`No such file or folder: ${tildify(p)}`);
          if (input.reveal) argv.push("-R");
          else if (input.withApp) argv.push("-a", input.withApp);
          argv.push(p);
          label = tildify(p);
        }
        const r = await runCmd(argv, { timeoutMs: 15_000 });
        if (r.exitCode !== 0) return errorResult(`open failed: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
        ctx.log("info", "open_item", { kind, label });
        return textResult(`${input.reveal ? "Revealed" : "Opened"} ${label}${input.withApp ? ` with ${input.withApp}` : ""}.`, `opened ${label}`);
      },
    }),
  ],
  async selfTest() {
    const t0 = Date.now();
    // `open` with no args prints usage and exits 1 — enough to prove the binary runs.
    const r = await runCmd(["open"], { timeoutMs: 5000 });
    return { ok: /usage/i.test(r.stderr + r.stdout) || r.exitCode === 0, detail: "open binary present.", durationMs: Date.now() - t0 };
  },
};
