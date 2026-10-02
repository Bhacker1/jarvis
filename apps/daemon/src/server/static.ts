import fs from "node:fs";
import path from "node:path";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

/** Resolve a request path to a file in the static export (handles Next's
 *  trailingSlash directory/index.html layout). Returns null if not found. */
export function resolveStaticFile(root: string, urlPath: string): string | null {
  let p = decodeURIComponent(urlPath.split("?")[0]);
  if (p === "" || p === "/") p = "/index.html";
  const normalized = path.posix.normalize(p);
  // Reject traversal SEGMENTS only. Build tools emit legitimate file names that merely
  // contain ".." (Turbopack chunk "153q_lrf05qt..js" broke the dashboard); the realpath
  // containment check below is the real guard.
  if (normalized.split("/").some((seg) => seg === "..")) return null;
  const candidates = [
    path.join(root, normalized),
    path.join(root, normalized, "index.html"),
    path.join(root, normalized + ".html"),
    path.join(root, normalized.replace(/\/$/, "") + ".html"),
  ];
  // Resolve symlinks and confirm the real target stays inside the root, so a
  // symlink planted in the export can't be used to read arbitrary files.
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return null;
  }
  for (const c of candidates) {
    try {
      if (!fs.statSync(c).isFile()) continue;
      const real = fs.realpathSync(c);
      if (real === realRoot || real.startsWith(realRoot + path.sep)) return real;
    } catch {
      /* keep trying */
    }
  }
  return null;
}

export function mimeFor(file: string): string {
  return MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
}
