// code_search connector — grep across the user's registered project roots
// (setting `dev.projectRoots`, string[] of absolute/~ paths; falls back to
// `dev.defaultRepo`). Prefers ripgrep when installed, else `grep -rn`.
// Everything is read-only; results are capped by count and by text size.
import { existsSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { z } from "zod/v4";
import type { Connector, ConnectorContext, Tool } from "@jarvis/core";
import { capText, clampInt, defineTool, errorResult, jsonResult, runCmd, settingString, settingStringList, which } from "../_util/dev-common";
import { expandHome } from "./git";

const SEARCH_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESULTS = 100;
const HARD_MAX_RESULTS = 500;
const MAX_LINE_CHARS = 300;

const EXCLUDE_DIRS = ["node_modules", ".git", "dist", "build", ".next", "out", "coverage", ".turbo", ".cache", "target", "vendor", "__pycache__", ".venv", "venv"];

export interface SearchHit {
  file: string;
  line: number;
  text: string;
}

/** Resolve the configured roots to existing absolute directories (pure given a lookup). */
export function resolveRoots(ctx: Pick<ConnectorContext, "getSetting">, only?: string[]): { roots: string[]; missing: string[] } {
  let configured = settingStringList(ctx as never, "dev.projectRoots");
  if (!configured.length) {
    const def = settingString(ctx as never, "dev.defaultRepo");
    if (def) configured = [def];
  }
  const expanded = configured.map((p) => {
    const e = expandHome(p);
    return isAbsolute(e) ? e : resolve(process.cwd(), e);
  });
  const roots: string[] = [];
  const missing: string[] = [];
  for (const d of expanded) {
    if (existsSync(d) && statSync(d).isDirectory()) roots.push(d);
    else missing.push(d);
  }
  let selected = roots;
  if (only && only.length) {
    const wanted = only.map((o) => expandHome(o));
    selected = roots.filter((r) => wanted.some((w) => w === r || basename(r) === w || r.endsWith(`/${w}`)));
    // Allow ad-hoc absolute dirs that are inside a configured root.
    for (const w of wanted) {
      const abs = isAbsolute(w) ? w : null;
      if (abs && existsSync(abs) && roots.some((r) => abs === r || abs.startsWith(`${r}/`)) && !selected.includes(abs)) selected.push(abs);
    }
  }
  return { roots: Array.from(new Set(selected)), missing };
}

/** Map a user-facing file-type filter to rg `-t`/glob and grep `--include` (pure). */
export function fileTypeGlobs(types: readonly string[] | undefined): string[] {
  if (!types || !types.length) return [];
  const out: string[] = [];
  for (const t0 of types) {
    const t = t0.trim().replace(/^\*?\./, "").toLowerCase();
    if (!t) continue;
    if (t.includes("*") || t.includes("/")) {
      out.push(t0.trim());
      continue;
    }
    const aliases: Record<string, string[]> = {
      ts: ["ts", "tsx", "mts", "cts"],
      js: ["js", "jsx", "mjs", "cjs"],
      py: ["py", "pyi"],
      md: ["md", "mdx"],
      yaml: ["yaml", "yml"],
      yml: ["yaml", "yml"],
      sh: ["sh", "bash", "zsh"],
      css: ["css", "scss", "sass", "less"],
      html: ["html", "htm"],
      swift: ["swift"],
      rs: ["rs"],
      go: ["go"],
      json: ["json", "jsonc"],
    };
    for (const ext of aliases[t] ?? [t]) out.push(`*.${ext}`);
  }
  return Array.from(new Set(out));
}

/** Build the ripgrep argv (pure). */
export function buildRgArgs(opts: { pattern: string; regex: boolean; caseSensitive: boolean; globs: string[]; maxResults: number; roots: string[] }): string[] {
  const args = ["--line-number", "--no-heading", "--color", "never", "--with-filename", "--max-columns", String(MAX_LINE_CHARS), "--max-columns-preview", "--max-count", "50", "--max-filesize", "2M", "--no-messages"];
  if (!opts.regex) args.push("--fixed-strings");
  if (!opts.caseSensitive) args.push("--ignore-case");
  for (const d of EXCLUDE_DIRS) args.push("--glob", `!${d}/**`);
  for (const g of opts.globs) args.push("--glob", g);
  args.push("-e", opts.pattern, "--", ...opts.roots);
  return args;
}

/** Build the GNU/BSD grep argv (pure). */
export function buildGrepArgs(opts: { pattern: string; regex: boolean; caseSensitive: boolean; globs: string[]; roots: string[] }): string[] {
  const args = ["-rn", "-I", "--color=never", "-s"];
  if (!opts.regex) args.push("-F");
  else args.push("-E");
  if (!opts.caseSensitive) args.push("-i");
  for (const d of EXCLUDE_DIRS) args.push(`--exclude-dir=${d}`);
  for (const g of opts.globs) args.push(`--include=${g}`);
  args.push("-e", opts.pattern, "--", ...opts.roots);
  return args;
}

/** Parse `file:line:text` lines (pure). Handles paths containing ':' by splitting on the first ':<digits>:'. */
export function parseGrepOutput(text: string, maxResults: number): { hits: SearchHit[]; truncated: boolean } {
  const hits: SearchHit[] = [];
  let truncated = false;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const m = /^(.*?):(\d+):(.*)$/.exec(line);
    if (!m) continue;
    if (hits.length >= maxResults) {
      truncated = true;
      break;
    }
    const t = m[3] ?? "";
    hits.push({ file: m[1] ?? "", line: Number(m[2]), text: t.length > MAX_LINE_CHARS ? `${t.slice(0, MAX_LINE_CHARS)}…` : t });
  }
  return { hits, truncated };
}

/** Group hits by file and make paths relative to the matching root (pure). */
export function groupHits(hits: readonly SearchHit[], roots: readonly string[]): { root: string; file: string; matches: { line: number; text: string }[] }[] {
  const byFile = new Map<string, { root: string; file: string; matches: { line: number; text: string }[] }>();
  for (const h of hits) {
    const root = roots.find((r) => h.file === r || h.file.startsWith(`${r}/`)) ?? "";
    const rel = root ? relative(root, h.file) : h.file;
    const key = `${root}\u0000${rel}`;
    let g = byFile.get(key);
    if (!g) {
      g = { root: root ? basename(root) : "", file: rel, matches: [] };
      byFile.set(key, g);
    }
    g.matches.push({ line: h.line, text: h.text.trimEnd() });
  }
  return [...byFile.values()];
}

function searchTool(): Tool {
  return defineTool({
    name: "code_search",
    description:
      "Search source code across the user's registered project roots (setting `dev.projectRoots`) for a string or regex. Returns file, line number and the matching line, grouped by file. Skips node_modules/.git/build output. Use it to find where something is defined or used before reading files.",
    inputSchema: z.object({
      pattern: z.string().min(1).max(500).describe("Text to find. Treated literally unless `regex` is true."),
      regex: z.boolean().optional().describe("Interpret `pattern` as a regular expression (default false)."),
      caseSensitive: z.boolean().optional().describe("Case-sensitive match (default false)."),
      fileTypes: z.array(z.string()).max(10).optional().describe("Restrict to file types/globs, e.g. ['ts','tsx'] or ['*.swift','src/**/*.py']."),
      roots: z.array(z.string()).max(10).optional().describe("Subset of project roots to search (names like 'jarvis' or absolute paths). Default: all configured roots."),
      maxResults: z.number().int().min(1).max(HARD_MAX_RESULTS).optional().describe(`Cap on matches (default ${DEFAULT_MAX_RESULTS}).`),
    }),
    risk: "read",
    async run(ctx, input) {
      const { roots, missing } = resolveRoots(ctx, input.roots);
      if (!roots.length) {
        const cfg = settingStringList(ctx, "dev.projectRoots");
        if (!cfg.length && !settingString(ctx, "dev.defaultRepo")) return errorResult("No project roots configured. Set `dev.projectRoots` (list of directories) or `dev.defaultRepo`.");
        return errorResult(`None of the requested roots exist/are configured. Configured: ${cfg.join(", ") || "(none)"}${missing.length ? `; missing on disk: ${missing.join(", ")}` : ""}`);
      }
      const maxResults = clampInt(input.maxResults, DEFAULT_MAX_RESULTS, 1, HARD_MAX_RESULTS);
      const globs = fileTypeGlobs(input.fileTypes);
      const common = { pattern: input.pattern, regex: Boolean(input.regex), caseSensitive: Boolean(input.caseSensitive), globs, roots };
      const rg = which("rg");
      const argv = rg ? [rg, ...buildRgArgs({ ...common, maxResults })] : ["grep", ...buildGrepArgs(common)];
      const r = await runCmd(argv, { timeoutMs: SEARCH_TIMEOUT_MS, signal: ctx.signal, maxBytes: 4 * 1024 * 1024 });
      // rg/grep exit 1 = no matches, 2 = error (but partial output is fine)
      if (r.exitCode === 2 && !r.stdout.trim()) {
        const err = r.stderr.trim().split("\n")[0] ?? "";
        if (/regex parse error|invalid|unmatched|repetition/i.test(err)) return errorResult(`Invalid regular expression: ${err}`);
        return errorResult(`search failed: ${capText(err || r.stderr, 500)}`);
      }
      const { hits, truncated } = parseGrepOutput(r.stdout, maxResults);
      const files = groupHits(hits, roots);
      return jsonResult(
        {
          pattern: input.pattern,
          engine: rg ? "ripgrep" : "grep",
          roots: roots.map((x) => basename(x)),
          totalMatches: hits.length,
          truncated: truncated || r.truncated || r.timedOut,
          timedOut: r.timedOut,
          files,
        },
        hits.length ? `${hits.length}${truncated ? "+" : ""} match(es) in ${files.length} file(s)` : "no matches",
      );
    },
  });
}

function listRootsTool(): Tool {
  return defineTool({
    name: "code_search_roots",
    description: "List the project roots code_search will look in (from setting `dev.projectRoots`) and flag any that do not exist on disk. Read-only.",
    inputSchema: z.object({}),
    risk: "read",
    async run(ctx) {
      const { roots, missing } = resolveRoots(ctx);
      return jsonResult({ roots, missing, engine: which("rg") ? "ripgrep" : "grep" }, `${roots.length} root(s)`);
    },
  });
}

export const codeSearchConnector: Connector = {
  id: "code_search",
  name: "Code search",
  category: "dev",
  description: "grep/ripgrep across registered project directories with file-type filters and result caps. Read-only.",
  icon: "search-code",
  requirements: [
    { key: "dev.projectRoots", label: "Project roots", kind: "setting", help: "List of directories to search, e.g. [\"~/jarvis\", \"~/leadforge\"]. Falls back to dev.defaultRepo.", placeholder: '["~/jarvis"]' },
    { key: "rg", label: "ripgrep (optional, faster)", kind: "binary", optional: true, help: "`brew install ripgrep`; plain grep is used otherwise." },
  ],
  guidance: "code_search is the fastest way to locate symbols or strings across the user's projects. Narrow with fileTypes and roots when the first query returns too much; then read the specific file.",
  status(ctx: ConnectorContext) {
    const { roots, missing } = resolveRoots(ctx);
    const engine = which("rg") ? "ripgrep" : which("grep") ? "grep" : null;
    if (!engine) return { state: "unavailable", detail: "neither rg nor grep found on PATH" };
    if (!roots.length) return { state: "needs_setup", detail: `No existing project roots. Set \`dev.projectRoots\` to a list of directories${missing.length ? ` (configured but missing: ${missing.join(", ")})` : ""}.`, missing: ["dev.projectRoots"] };
    return { state: "ready", detail: `${engine}; ${roots.length} root(s)${missing.length ? `, ${missing.length} configured path(s) missing on disk` : ""}` };
  },
  tools() {
    return [searchTool(), listRootsTool()];
  },
  async selfTest(ctx) {
    const started = Date.now();
    const { roots, missing } = resolveRoots(ctx);
    const engine = which("rg") ? "ripgrep" : which("grep") ? "grep" : null;
    if (!engine) return { ok: false, detail: "no search binary", durationMs: Date.now() - started };
    if (!roots.length) return { ok: false, detail: "no project roots exist", durationMs: Date.now() - started };
    return { ok: true, detail: `${engine} over ${roots.length} root(s)${missing.length ? `; missing: ${missing.join(", ")}` : ""}`, durationMs: Date.now() - started };
  },
};
