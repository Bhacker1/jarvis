// Local documents from the folders in setting `knowledge.folders` (default
// ~/Documents + ~/Desktop): .md/.txt read directly; .rtf/.doc/.docx through
// macOS `textutil`; .pdf through `pdftotext` when installed, otherwise skipped.
// ≤ 2 MB per file, newest `knowledge.docMaxFiles` (500) files, hidden dirs,
// node_modules, .git and ~/Library are never walked.
import fs from "node:fs";
import path from "node:path";
import { expandHome, getDocMaxFiles, getKnowledgeFolders } from "../settings";
import type { KnowledgeSource } from "../types";

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_DEPTH = 6;
export const TEXT_EXT = new Set([".md", ".markdown", ".txt"]);
export const TEXTUTIL_EXT = new Set([".rtf", ".rtfd", ".doc", ".docx", ".odt", ".webarchive"]);
export const PDF_EXT = new Set([".pdf"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "Library", "dist", "build", "out", ".next", "target", "venv", ".venv", "__pycache__", "Pods", "DerivedData"]);
const CONVERT_TIMEOUT_MS = 20_000;

export interface FoundFile {
  path: string;
  size: number;
  mtimeMs: number;
  ext: string;
}

let pdftotextPath: string | null | undefined;
export function findPdftotext(): string | null {
  if (pdftotextPath !== undefined) return pdftotextPath;
  pdftotextPath = Bun.which("pdftotext") ?? null;
  return pdftotextPath;
}

/** Files we can read under `roots`, newest first, capped. Pure apart from fs reads. */
export function walkFolders(roots: string[], opts: { maxFiles?: number; maxDepth?: number; pdf?: boolean } = {}): FoundFile[] {
  const maxFiles = opts.maxFiles ?? getDocMaxFiles();
  const maxDepth = opts.maxDepth ?? MAX_DEPTH;
  const found: FoundFile[] = [];
  const seen = new Set<string>();
  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth || found.length > maxFiles * 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.endsWith(".app") || e.name.endsWith(".photoslibrary")) continue;
        visit(full, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      const ext = path.extname(e.name).toLowerCase();
      if (!TEXT_EXT.has(ext) && !TEXTUTIL_EXT.has(ext) && !(opts.pdf !== false && PDF_EXT.has(ext))) continue;
      try {
        const st = fs.statSync(full);
        if (st.size === 0 || st.size > MAX_FILE_BYTES) continue;
        if (seen.has(full)) continue;
        seen.add(full);
        found.push({ path: full, size: st.size, mtimeMs: st.mtimeMs, ext });
      } catch {
        /* unreadable */
      }
    }
  };
  for (const r of roots) {
    const dir = expandHome(r);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    visit(dir, 0);
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, maxFiles);
}

async function runText(cmd: string[], timeoutMs = CONVERT_TIMEOUT_MS): Promise<string | null> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const out = await new Response(proc.stdout).text();
    clearTimeout(timer);
    const code = await proc.exited;
    return code === 0 ? out : null;
  } catch {
    return null;
  }
}

/** Extracts plain text from one file, or null when unsupported / failed. */
export async function extractText(file: FoundFile): Promise<string | null> {
  if (TEXT_EXT.has(file.ext)) {
    try {
      return fs.readFileSync(file.path, "utf8");
    } catch {
      return null;
    }
  }
  if (TEXTUTIL_EXT.has(file.ext)) {
    if (!Bun.which("textutil")) return null;
    return runText(["textutil", "-convert", "txt", "-stdout", file.path]);
  }
  if (PDF_EXT.has(file.ext)) {
    const bin = findPdftotext();
    if (!bin) return null;
    return runText([bin, "-layout", "-l", "60", file.path, "-"]);
  }
  return null;
}

export const documentsSource: KnowledgeSource = {
  id: "documents",
  label: "Documents folders",
  cheap: false,
  status: () => {
    const folders = getKnowledgeFolders();
    const present = folders.filter((f) => {
      try {
        return fs.statSync(expandHome(f)).isDirectory();
      } catch {
        return false;
      }
    });
    if (present.length === 0) return { state: "needs_setup", detail: `none of the configured folders exist (${folders.join(", ")})` };
    return { state: "ready", detail: `${present.join(", ")}${findPdftotext() ? "" : " (pdftotext not installed: PDFs skipped)"}` };
  },
  async ingest(ctx, since) {
    const files = walkFolders(getKnowledgeFolders());
    const keep = new Set<string>();
    for (const f of files) {
      if (ctx.signal?.aborted) return;
      keep.add(f.path);
      if (since !== undefined && f.mtimeMs <= since) continue;
      const text = await extractText(f);
      if (text === null) continue;
      ctx.upsert({ sourceRef: f.path, title: path.basename(f.path), text: `${path.basename(f.path)}\n${f.path}\n\n${text}`, updatedAt: Math.floor(f.mtimeMs) });
    }
    if (since === undefined) for (const ref of ctx.existingRefs()) if (!keep.has(ref)) ctx.remove(ref);
  },
};
