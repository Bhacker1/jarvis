// clipboard connector — pbpaste / pbcopy.
import { z } from "zod/v4";
import type { Connector } from "@jarvis/core";
import { runCmd } from "../../_util/sys-exec";
import { defineTool, errorResult, textResult } from "../../_util/sys-result";
import { macStatus } from "../../_util/sys-apple";

export const clipboardConnector: Connector = {
  id: "clipboard",
  name: "Clipboard",
  category: "system",
  description: "Read and set the macOS clipboard (text).",
  icon: "clipboard",
  requirements: [],
  guidance: "clipboard_get is handy when the user says 'this' or 'what I copied'. clipboard_set replaces the clipboard — tell the user you did.",
  status: () => macStatus(["pbpaste", "pbcopy"]),
  tools: () => [
    defineTool({
      name: "clipboard_get",
      description: "Return the current clipboard contents as text (empty if the clipboard holds no text, e.g. only an image). Capped at 20k characters.",
      inputSchema: z.object({}),
      risk: "read",
      async run() {
        const r = await runCmd(["pbpaste"], { timeoutMs: 5000 });
        if (r.exitCode !== 0) return errorResult(`pbpaste failed: ${r.stderr}`);
        if (!r.stdout) return textResult("(clipboard has no text content)", "clipboard empty");
        return textResult(r.stdout, `clipboard: ${r.stdout.length} chars`);
      },
    }),
    defineTool({
      name: "clipboard_set",
      description: "Replace the clipboard contents with the given text so the user can paste it anywhere.",
      inputSchema: z.object({ text: z.string().max(1_000_000).describe("Text to place on the clipboard.") }),
      risk: "write",
      async run(_ctx, input) {
        const r = await runCmd(["pbcopy"], { timeoutMs: 5000, stdin: input.text });
        if (r.exitCode !== 0) return errorResult(`pbcopy failed: ${r.stderr}`);
        return textResult(`Copied ${input.text.length} characters to the clipboard.`, "clipboard set");
      },
    }),
  ],
  async selfTest() {
    const t0 = Date.now();
    const r = await runCmd(["pbpaste"], { timeoutMs: 5000 });
    return { ok: r.exitCode === 0, detail: r.exitCode === 0 ? `pbpaste ok (${r.stdout.length} chars currently).` : r.stderr, durationMs: Date.now() - t0 };
  },
};
