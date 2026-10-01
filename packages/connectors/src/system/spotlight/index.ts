// spotlight connector — mdfind with kind filters.
import { z } from "zod/v4";
import { statSync } from "node:fs";
import type { Connector } from "@jarvis/core";
import { runCmd } from "../../_util/sys-exec";
import { expandPath, formatBytes, tildify } from "../../_util/sys-paths";
import { defineTool, errorResult, textResult } from "../../_util/sys-result";
import { macStatus } from "../../_util/sys-apple";

const KINDS = ["any", "folder", "document", "pdf", "image", "movie", "music", "audio", "presentation", "spreadsheet", "text", "app", "email", "contact", "event", "bookmark", "archive", "source"] as const;

const Input = z.object({
  query: z.string().min(1).describe("Words to search for (Spotlight matches file names and indexed contents). You may also pass a raw mdfind predicate like kMDItemFSName == '*.pdf'c."),
  kind: z.enum(KINDS).default("any").describe("Restrict to a Spotlight kind (document, pdf, image, movie, music, app, folder, presentation, spreadsheet, source, …)."),
  nameOnly: z.boolean().default(false).describe("Match the file name only, not contents."),
  onlyIn: z.string().optional().describe("Limit to this folder (recursively). ~ ok."),
  modifiedWithinDays: z.number().int().min(1).max(3650).optional().describe("Only items modified in the last N days."),
  limit: z.number().int().min(1).max(200).default(30).describe("Maximum results (default 30)."),
});

/** Build the mdfind argv. Exported for tests. */
export function buildMdfindArgs(input: z.output<typeof Input>): string[] {
  const argv = ["mdfind"];
  if (input.onlyIn) argv.push("-onlyin", expandPath(input.onlyIn));
  const raw = /kMDItem\w+\s*(==|!=|>|<|>=|<=)/.test(input.query);
  const parts: string[] = [];
  if (raw) parts.push(`(${input.query})`);
  else if (input.nameOnly) parts.push(`(kMDItemFSName == "*${input.query.replace(/"/g, '\\"')}*"cd)`);
  else {
    // Full-text + filename, case/diacritic-insensitive word match.
    const words = input.query.split(/\s+/).filter(Boolean);
    parts.push(`(${words.map((w) => `(kMDItemTextContent == "${w.replace(/"/g, '\\"')}*"cdw || kMDItemFSName == "*${w.replace(/"/g, '\\"')}*"cd || kMDItemDisplayName == "*${w.replace(/"/g, '\\"')}*"cd)`).join(" && ")})`);
  }
  if (input.kind !== "any") parts.push(kindPredicate(input.kind));
  if (input.modifiedWithinDays) parts.push(`(kMDItemFSContentChangeDate >= $time.today(-${input.modifiedWithinDays}))`);
  argv.push(parts.join(" && "));
  return argv;
}

function kindPredicate(kind: (typeof KINDS)[number]): string {
  switch (kind) {
    case "folder":
      return `(kMDItemContentType == "public.folder")`;
    case "pdf":
      return `(kMDItemContentType == "com.adobe.pdf")`;
    case "image":
      return `(kMDItemContentTypeTree == "public.image")`;
    case "movie":
      return `(kMDItemContentTypeTree == "public.movie")`;
    case "music":
    case "audio":
      return `(kMDItemContentTypeTree == "public.audio")`;
    case "presentation":
      return `(kMDItemContentTypeTree == "public.presentation")`;
    case "spreadsheet":
      return `(kMDItemContentTypeTree == "public.spreadsheet" || kMDItemContentType == "com.microsoft.excel.xls" || kMDItemContentType == "org.openxmlformats.spreadsheetml.sheet" || kMDItemContentType == "com.apple.iwork.numbers.sffnumbers")`;
    case "text":
      return `(kMDItemContentTypeTree == "public.text")`;
    case "app":
      return `(kMDItemContentType == "com.apple.application-bundle")`;
    case "email":
      return `(kMDItemContentType == "com.apple.mail.emlx")`;
    case "contact":
      return `(kMDItemContentType == "com.apple.addressbook.person")`;
    case "event":
      return `(kMDItemContentType == "com.apple.ical.ics" || kMDItemContentTypeTree == "com.apple.ical.event")`;
    case "bookmark":
      return `(kMDItemContentType == "com.apple.safari.bookmark")`;
    case "archive":
      return `(kMDItemContentTypeTree == "public.archive")`;
    case "source":
      return `(kMDItemContentTypeTree == "public.source-code")`;
    case "document":
    default:
      return `(kMDItemContentTypeTree == "public.content" && kMDItemContentTypeTree != "public.image" && kMDItemContentTypeTree != "public.movie" && kMDItemContentTypeTree != "public.audio")`;
  }
}

export const spotlightConnector: Connector = {
  id: "spotlight",
  name: "Spotlight",
  category: "system",
  description: "Search the Mac's Spotlight index for files, documents, apps and more by name or content, with kind and date filters.",
  icon: "search",
  requirements: [],
  guidance: "spotlight_search is the fastest way to find a file anywhere on the Mac by name or words inside it. Use search_files when you need the matching lines, not just paths.",
  status: () => macStatus(["mdfind"]),
  tools: () => [
    defineTool({
      name: "spotlight_search",
      description: "Search Spotlight (mdfind) for items matching words in their name or content, optionally limited to a kind (pdf, image, document, app, folder, …), a folder, and a recent-modification window. Returns paths with size and modified date, most recently modified first.",
      inputSchema: Input,
      risk: "read",
      async run(ctx, input) {
        const argv = buildMdfindArgs(input);
        const r = await runCmd(argv, { timeoutMs: 30_000, signal: ctx.signal, maxBytes: 4 * 1024 * 1024 });
        if (r.exitCode !== 0 && !r.stdout.trim()) return errorResult(`mdfind failed: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
        const paths = r.stdout.split("\n").filter(Boolean);
        const rows = paths
          .map((p) => {
            try {
              const st = statSync(p);
              return { path: p, size: st.isDirectory() ? null : st.size, mtime: st.mtimeMs };
            } catch {
              return { path: p, size: null, mtime: 0 };
            }
          })
          .sort((a, b) => b.mtime - a.mtime)
          .slice(0, input.limit);
        if (!rows.length) return textResult(`Spotlight found nothing for "${input.query}"${input.kind !== "any" ? ` (kind ${input.kind})` : ""}${input.onlyIn ? ` in ${input.onlyIn}` : ""}.`, "0 results");
        const text = [
          `${paths.length} result${paths.length === 1 ? "" : "s"}${paths.length > rows.length ? ` (showing ${rows.length} most recent)` : ""}:`,
          ...rows.map((x) => `${x.mtime ? new Date(x.mtime).toISOString().slice(0, 10) : "          "}  ${(x.size !== null ? formatBytes(x.size) : "dir").padStart(9)}  ${tildify(x.path)}`),
        ].join("\n");
        return textResult(text, `${paths.length} spotlight results`);
      },
    }),
  ],
  async selfTest() {
    const t0 = Date.now();
    const r = await runCmd(["mdfind", "-onlyin", "/System/Applications", "-name", "Calculator"], { timeoutMs: 15_000 });
    const ok = r.exitCode === 0 && /Calculator\.app/.test(r.stdout);
    return { ok, detail: ok ? "Spotlight index responds." : `mdfind returned exit ${r.exitCode}${r.stderr ? `: ${r.stderr.trim()}` : ""} — Spotlight indexing may be disabled.`, durationMs: Date.now() - t0 };
  },
};
