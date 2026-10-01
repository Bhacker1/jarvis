// applescript connector — run arbitrary AppleScript / JXA (risk: shell).
import { z } from "zod/v4";
import type { Connector } from "@jarvis/core";
import { runOsa } from "../../_util/sys-osa";
import { defineTool, errorResult, textResult } from "../../_util/sys-result";
import { macStatus } from "../../_util/sys-apple";
import { osascriptWorks } from "../../_util/sys-osa";

const Input = z.object({
  script: z.string().min(1).max(100_000).describe("The complete script source. Its final expression/return value is returned as text."),
  timeoutSec: z.number().int().min(1).max(300).default(30).describe("Kill the script after this many seconds (default 30). Scripts that show dialogs block until answered."),
});

export const applescriptConnector: Connector = {
  id: "applescript",
  name: "AppleScript / JXA",
  category: "system",
  description: "Run arbitrary AppleScript or JavaScript for Automation to control any scriptable Mac app.",
  icon: "scroll",
  requirements: [
    {
      key: "permission.automation",
      label: "Automation permissions",
      kind: "permission",
      optional: true,
      help: "Each target app prompts for Automation permission the first time. System Events UI scripting additionally needs Accessibility permission for the daemon process.",
    },
  ],
  guidance:
    "Reach for run_applescript / run_jxa only when no dedicated Apple connector tool covers the need (Messages, Mail, Notes, Reminders, Calendar, Contacts, Music, Safari, Finder all have their own tools). Both are arbitrary code execution and ask for approval. Return a single string from the script (join lists yourself) for a clean result; avoid `display dialog` unless the user asked for one.",
  status: () => macStatus(["osascript"]),
  tools: () => [
    defineTool({
      name: "run_applescript",
      description: "Execute AppleScript source via osascript and return its result text. Can control any scriptable app (tell application \"X\" …) and System Events. Arbitrary code — requires approval. Explains Automation-permission errors (-1743) when they occur.",
      inputSchema: Input,
      risk: "shell",
      async run(ctx, input) {
        ctx.log("info", "run_applescript", { chars: input.script.length });
        const r = await runOsa(input.script, { timeoutMs: input.timeoutSec * 1000, signal: ctx.signal });
        if (!r.ok) return errorResult(`AppleScript error (${r.errorKind}): ${r.error}`);
        return textResult(r.output || "(no result)", "applescript ok");
      },
    }),
    defineTool({
      name: "run_jxa",
      description: "Execute JavaScript for Automation (JXA) via `osascript -l JavaScript` and return the result. Use `Application('Name')` to script apps and `$`/ObjC bridge for Foundation. Arbitrary code — requires approval.",
      inputSchema: Input,
      risk: "shell",
      async run(ctx, input) {
        ctx.log("info", "run_jxa", { chars: input.script.length });
        const r = await runOsa(input.script, { language: "JavaScript", timeoutMs: input.timeoutSec * 1000, signal: ctx.signal });
        if (!r.ok) return errorResult(`JXA error (${r.errorKind}): ${r.error}`);
        return textResult(r.output || "(no result)", "jxa ok");
      },
    }),
  ],
  selfTest: () => osascriptWorks(),
};
