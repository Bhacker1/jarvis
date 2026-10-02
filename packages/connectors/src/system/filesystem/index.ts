// filesystem connector — read/list/search (read), write/move (write), delete (destructive).
// Paths accept ~ and are resolved against the home directory. System trees and the
// home directory itself are refused for write/move/delete (defence in depth).
import { z } from "zod/v4";
import { existsSync, mkdirSync, promises as fsp, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Connector } from "@jarvis/core";
import { capText, runCmd, which } from "../../_util/sys-exec";
import { expandPath, formatBytes, isProtectedPath, isSensitiveUserPath, isWithin, tildify } from "../../_util/sys-paths";
import { defineTool, errorResult, textResult } from "../../_util/sys-result";
import { macStatus } from "../../_util/sys-apple";

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_WRITE_BYTES = 10 * 1024 * 1024;

const ReadFileInput = z.object({
  path: z.string().min(1).describe("File path. ~ is expanded; relative paths resolve against the home directory."),
  offset: z.number().int().min(1).default(1).describe("1-based line number to start from (default 1)."),
  limit: z.number().int().min(1).max(5000).default(400).describe("Maximum number of lines to return (default 400). Use offset+limit to page through large files."),
});

const ListDirInput = z.object({
  path: z.string().default("~").describe("Directory to list (default: home). ~ is expanded."),
  showHidden: z.boolean().default(false).describe("Include dot-files."),
  limit: z.number().int().min(1).max(2000).default(300).describe("Maximum entries to return (sorted: directories first, then by name)."),
});

const SearchFilesInput = z.object({
  query: z.string().min(1).describe("Text or regular expression to search for inside files."),
  path: z.string().default("~").describe("Directory (or single file) to search in. Defaults to the home directory — prefer a narrower path when you know it."),
  regex: z.boolean().default(false).describe("Treat query as a regex (default: literal text)."),
  caseSensitive: z.boolean().default(false).describe("Case-sensitive match (default: insensitive)."),
  glob: z.string().optional().describe("Only search files whose name matches this glob, e.g. '*.ts' or '*.md'."),
  filenamesOnly: z.boolean().default(false).describe("When true, search FILE NAMES (find) instead of file contents; query is then a case-insensitive substring of the name."),
  maxResults: z.number().int().min(1).max(500).default(100).describe("Stop after this many matches."),
});

const WriteFileInput = z.object({
  path: z.string().min(1).describe("Destination file path. Parent directories are created."),
  content: z.string().describe("Full text content to write (UTF-8)."),
  append: z.boolean().default(false).describe("Append instead of overwrite."),
  overwrite: z.boolean().default(true).describe("Allow replacing an existing file (default true). Set false to fail if it exists."),
});

const MovePathInput = z.object({
  from: z.string().min(1).describe("Existing file or directory."),
  to: z.string().min(1).describe("New path (a full destination path, or an existing directory to move into)."),
  overwrite: z.boolean().default(false).describe("Replace the destination if it already exists."),
});

const DeletePathInput = z.object({
  path: z.string().min(1).describe("File or directory to delete permanently (NOT moved to Trash — use finder_move_to_trash for a recoverable delete)."),
  recursive: z.boolean().default(false).describe("Required to delete a non-empty directory."),
});

function statSafe(p: string) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

/** Heuristic: NUL byte in the first 8k → binary. */
function looksBinary(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function guardWritable(p: string, dataDir?: string | null): string | null {
  if (isProtectedPath(p)) return `Refusing to modify a protected system path or the home directory itself: ${p}`;
  if (isSensitiveUserPath(p, { dataDir })) return `Refusing to modify ${tildify(p)}: JARVIS data dir, ~/Library and dotfiles/dot-directories are off-limits to the file tools. Ask the user to run this via run_command (which requires approval).`;
  return null;
}

export const filesystemConnector: Connector = {
  id: "filesystem",
  name: "Files",
  category: "system",
  description: "Read, list, search, write, move and delete files on this Mac. ~ expands to the home folder.",
  icon: "folder",
  requirements: [],
  guidance:
    "Use read_file with offset/limit to page through big files instead of reading everything. search_files uses ripgrep when installed, else grep -rn; narrow `path` and use `glob` to keep it fast. write_file and move_path are auto-approved (local, reversible); delete_path is permanent and asks for approval — prefer finder_move_to_trash when the user might want it back.",
  status: () => macStatus([], `Ready. Content search uses ${which("rg") ? "ripgrep" : "grep -rn"}.`),
  tools: () => [
    defineTool({
      name: "read_file",
      description:
        "Read a UTF-8 text file and return its contents with line numbers, from `offset` for up to `limit` lines. Returns size and total line count so you can page. Binary files return metadata only. Max 2 MiB read per call.",
      inputSchema: ReadFileInput,
      risk: "read",
      async run(_ctx, input) {
        const p = expandPath(input.path);
        const st = statSafe(p);
        if (!st) return errorResult(`No such file: ${tildify(p)}`);
        if (st.isDirectory()) return errorResult(`${tildify(p)} is a directory — use list_dir.`);
        const size = st.size;
        const fh = await fsp.open(p, "r");
        let buf: Uint8Array;
        try {
          const len = Math.min(size, MAX_READ_BYTES);
          buf = new Uint8Array(len);
          await fh.read(buf, 0, len, 0);
        } finally {
          await fh.close();
        }
        if (looksBinary(buf)) {
          return textResult(`${tildify(p)} is a binary file (${formatBytes(size)}, modified ${st.mtime.toISOString()}). Not displayable as text.`, "binary file");
        }
        const text = new TextDecoder("utf-8", { fatal: false }).decode(buf);
        const lines = text.split("\n");
        if (text.endsWith("\n")) lines.pop();
        const total = lines.length;
        const start = Math.min(input.offset - 1, Math.max(0, total));
        const slice = lines.slice(start, start + input.limit);
        const width = String(start + slice.length).length;
        const body = slice.map((l, i) => `${String(start + i + 1).padStart(width)}\t${l}`).join("\n");
        const header = `${tildify(p)} — ${formatBytes(size)}, ${total}${size > MAX_READ_BYTES ? "+ (first 2 MiB only)" : ""} lines, showing ${start + 1}-${start + slice.length}${start + slice.length < total ? ` (more: offset=${start + slice.length + 1})` : ""}`;
        return textResult(`${header}\n${body}`, `read ${basename(p)} (${slice.length} lines)`);
      },
    }),
    defineTool({
      name: "list_dir",
      description: "List a directory: name, kind (dir/file/link), size and modified time for each entry. Directories first, then files, alphabetical. Hidden files excluded unless showHidden.",
      inputSchema: ListDirInput,
      risk: "read",
      async run(_ctx, input) {
        const p = expandPath(input.path);
        const st = statSafe(p);
        if (!st) return errorResult(`No such directory: ${tildify(p)}`);
        if (!st.isDirectory()) return errorResult(`${tildify(p)} is a file, not a directory.`);
        let entries;
        try {
          entries = await fsp.readdir(p, { withFileTypes: true });
        } catch (e) {
          return errorResult(`Cannot read ${tildify(p)}: ${(e as Error).message}`);
        }
        const rows = entries
          .filter((e) => input.showHidden || !e.name.startsWith("."))
          .map((e) => {
            const full = join(p, e.name);
            const s = statSafe(full);
            const kind = e.isSymbolicLink() ? "link" : e.isDirectory() ? "dir" : "file";
            return { name: e.name, kind, size: kind === "file" && s ? s.size : null, modified: s ? s.mtime.toISOString() : null };
          })
          .sort((a, b) => (a.kind === "dir" ? 0 : 1) - (b.kind === "dir" ? 0 : 1) || a.name.localeCompare(b.name));
        const total = rows.length;
        const shown = rows.slice(0, input.limit);
        const text = [
          `${tildify(p)} — ${total} entr${total === 1 ? "y" : "ies"}${total > shown.length ? ` (showing ${shown.length})` : ""}`,
          ...shown.map((r) => `${r.kind === "dir" ? "d" : r.kind === "link" ? "l" : "-"}  ${(r.size !== null ? formatBytes(r.size) : "").padStart(10)}  ${r.modified?.slice(0, 16).replace("T", " ") ?? "                "}  ${r.name}${r.kind === "dir" ? "/" : ""}`),
        ].join("\n");
        return textResult(text, `${total} entries in ${basename(p) || p}`);
      },
    }),
    defineTool({
      name: "search_files",
      description:
        "Search for text inside files under a directory (ripgrep or grep -rn; returns path:line:match), or with filenamesOnly=true find files by name. Skips .git/node_modules. Narrow `path` and use `glob` for speed. Returns up to maxResults matches.",
      inputSchema: SearchFilesInput,
      risk: "read",
      async run(ctx, input) {
        const root = expandPath(input.path);
        if (!existsSync(root)) return errorResult(`No such path: ${tildify(root)}`);
        if (input.filenamesOnly) {
          const argv = ["find", root, "-not", "-path", "*/.git/*", "-not", "-path", "*/node_modules/*", "-iname", `*${input.query}*`];
          const r = await runCmd(argv, { timeoutMs: 60_000, signal: ctx.signal, maxBytes: 2 * 1024 * 1024 });
          const lines = r.stdout.split("\n").filter(Boolean).slice(0, input.maxResults).map((l) => tildify(l));
          return textResult(lines.length ? lines.join("\n") : `No file names containing "${input.query}" under ${tildify(root)}.`, `${lines.length} file(s) named like "${input.query}"`);
        }
        const rg = which("rg");
        let argv: string[];
        if (rg) {
          argv = [rg, "-n", "--no-heading", "--color", "never", "--max-count", "50", "--max-columns", "300", "--max-filesize", "5M"];
          if (!input.caseSensitive) argv.push("-i");
          if (!input.regex) argv.push("-F");
          if (input.glob) argv.push("-g", input.glob);
          argv.push("--", input.query, root);
        } else {
          argv = ["grep", "-rn", "-I", "--exclude-dir=.git", "--exclude-dir=node_modules", "--exclude-dir=.next", "--exclude-dir=dist"];
          if (!input.caseSensitive) argv.push("-i");
          argv.push(input.regex ? "-E" : "-F");
          if (input.glob) argv.push(`--include=${input.glob}`);
          argv.push("--", input.query, root);
        }
        const r = await runCmd(argv, { timeoutMs: 90_000, signal: ctx.signal, maxBytes: 4 * 1024 * 1024 });
        if (r.timedOut) return errorResult(`Search timed out under ${tildify(root)} — narrow the path or add a glob.`);
        // grep/rg exit 1 = no matches, 2 = error.
        if (r.exitCode === 2 && !r.stdout.trim()) return errorResult(`Search failed: ${capText(r.stderr, 1000) || "unknown error"}`);
        const all = r.stdout.split("\n").filter(Boolean);
        const lines = all.slice(0, input.maxResults).map((l) => tildify(l));
        const note = all.length > lines.length || r.truncated ? `\n…more matches exist (showing ${lines.length}); narrow the search.` : "";
        return textResult(lines.length ? lines.join("\n") + note : `No matches for "${input.query}" under ${tildify(root)}.`, `${lines.length} match(es) for "${input.query}"`);
      },
    }),
    defineTool({
      name: "write_file",
      description: "Write UTF-8 text to a file (creating parent directories). Overwrites by default; set append=true to add to the end, or overwrite=false to refuse if the file exists. System paths are refused.",
      inputSchema: WriteFileInput,
      risk: "write",
      async run(ctx, input) {
        const p = expandPath(input.path);
        const guard = guardWritable(p, ctx.dataDir);
        if (guard) return errorResult(guard);
        if (Buffer.byteLength(input.content, "utf8") > MAX_WRITE_BYTES) return errorResult("Content exceeds the 10 MiB write limit.");
        const st = statSafe(p);
        if (st?.isDirectory()) return errorResult(`${tildify(p)} is a directory.`);
        if (st && !input.append && !input.overwrite) return errorResult(`${tildify(p)} already exists and overwrite=false.`);
        mkdirSync(dirname(p), { recursive: true });
        if (input.append) await fsp.appendFile(p, input.content, "utf8");
        else await fsp.writeFile(p, input.content, "utf8");
        const bytes = Buffer.byteLength(input.content, "utf8");
        ctx.log("info", "write_file", { path: p, bytes, append: input.append });
        return textResult(`${input.append ? "Appended" : st ? "Overwrote" : "Created"} ${tildify(p)} (${formatBytes(bytes)} ${input.append ? "added" : "written"}).`, `wrote ${basename(p)}`);
      },
    }),
    defineTool({
      name: "move_path",
      description: "Move or rename a file or directory. If `to` is an existing directory, the item is moved inside it. Fails if the destination exists unless overwrite=true. Works across volumes (falls back to copy+delete).",
      inputSchema: MovePathInput,
      risk: "write",
      async run(ctx, input) {
        const from = expandPath(input.from);
        let to = expandPath(input.to);
        const sf = statSafe(from);
        if (!sf) return errorResult(`No such path: ${tildify(from)}`);
        for (const g of [guardWritable(from, ctx.dataDir), guardWritable(to, ctx.dataDir)]) if (g) return errorResult(g);
        const st = statSafe(to);
        if (st?.isDirectory() && !sf.isDirectory()) to = join(to, basename(from));
        else if (st?.isDirectory() && sf.isDirectory() && !input.overwrite) to = join(to, basename(from));
        if (sf.isDirectory() && isWithin(from, to)) return errorResult("Cannot move a directory inside itself.");
        const dest = statSafe(to);
        if (dest && !input.overwrite) return errorResult(`Destination exists: ${tildify(to)} (set overwrite=true to replace).`);
        mkdirSync(dirname(to), { recursive: true });
        try {
          if (dest && input.overwrite) await fsp.rm(to, { recursive: true, force: true });
          await fsp.rename(from, to);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "EXDEV") {
            await fsp.cp(from, to, { recursive: true, force: true });
            await fsp.rm(from, { recursive: true, force: true });
          } else throw e;
        }
        ctx.log("info", "move_path", { from, to });
        return textResult(`Moved ${tildify(from)} → ${tildify(to)}`, `moved ${basename(from)}`);
      },
    }),
    defineTool({
      name: "delete_path",
      description: "PERMANENTLY delete a file or directory (no Trash, no undo). Non-empty directories need recursive=true. Refuses system paths and the home directory. For a recoverable delete use finder_move_to_trash instead.",
      inputSchema: DeletePathInput,
      risk: "destructive",
      async run(ctx, input) {
        const p = expandPath(input.path);
        const guard = guardWritable(p, ctx.dataDir);
        if (guard) return errorResult(guard);
        const st = statSafe(p);
        if (!st) return errorResult(`No such path: ${tildify(p)}`);
        if (st.isDirectory()) {
          const entries = await fsp.readdir(p);
          if (entries.length && !input.recursive) return errorResult(`${tildify(p)} is a non-empty directory (${entries.length} entries); pass recursive=true to delete it.`);
          await fsp.rm(p, { recursive: true, force: true });
        } else {
          await fsp.unlink(p);
        }
        ctx.log("warn", "delete_path", { path: p, dir: st.isDirectory() });
        return textResult(`Deleted ${tildify(p)}${st.isDirectory() ? " (directory)" : ` (${formatBytes(st.size)})`}.`, `deleted ${basename(p)}`);
      },
    }),
  ],
  async selfTest(ctx) {
    const t0 = Date.now();
    try {
      const dir = join(ctx.dataDir || process.env.TMPDIR || "/tmp", "selftest");
      mkdirSync(dir, { recursive: true });
      const f = join(dir, `fs-${Date.now()}.txt`);
      await fsp.writeFile(f, "ok", "utf8");
      const back = await fsp.readFile(f, "utf8");
      await fsp.unlink(f);
      return { ok: back === "ok", detail: `Read/write under ${tildify(dir)} works; search via ${which("rg") ? "ripgrep" : "grep"}.`, durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
};

