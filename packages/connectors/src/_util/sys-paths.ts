// Path helpers shared by the filesystem / finder / spotlight connectors. Pure
// (no fs access) so they are unit-testable; callers do the I/O.
import { homedir } from "node:os";
import { isAbsolute, normalize, resolve, sep } from "node:path";

/**
 * Expand a user-supplied path: `~` and `~/x` → home, `$HOME`/`${HOME}` → home,
 * relative paths → resolved against `cwd` (default: the user's home, NOT the
 * daemon's cwd, which is meaningless to the user). Always returns an absolute,
 * normalised path. Never touches the filesystem.
 */
export function expandPath(input: string, opts: { home?: string; cwd?: string } = {}): string {
  const home = opts.home ?? homedir();
  let p = (input ?? "").trim();
  if (!p) p = home;
  // Strip wrapping quotes the model sometimes adds.
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) p = p.slice(1, -1);
  if (p === "~") p = home;
  else if (p.startsWith("~/")) p = home + p.slice(1);
  else if (p.startsWith("~")) {
    // ~otheruser — leave as a sibling of the home dir's parent (best effort).
    const parent = resolve(home, "..");
    p = resolve(parent, p.slice(1));
  }
  p = p.replace(/\$\{HOME\}|\$HOME\b/g, home);
  if (!isAbsolute(p)) p = resolve(opts.cwd ?? home, p);
  return normalize(p);
}

/** Replace a leading home dir with `~` for compact display. */
export function tildify(p: string, home: string = homedir()): string {
  if (p === home) return "~";
  if (p.startsWith(home + sep)) return "~" + p.slice(home.length);
  return p;
}

/** True when `child` is `parent` or lives under it (both must be absolute+normalised). */
export function isWithin(parent: string, child: string): boolean {
  const a = normalize(parent).replace(/\/+$/, "");
  const b = normalize(child).replace(/\/+$/, "");
  return b === a || b.startsWith(a + sep);
}

/**
 * Paths that must never be the target of a write/delete coming from the model.
 * The filesystem connector refuses these outright even though the policy layer
 * already gates destructive tools — defence in depth.
 */
export const PROTECTED_ROOTS: readonly string[] = [
  "/",
  "/System",
  "/Library",
  "/usr",
  "/bin",
  "/sbin",
  "/etc",
  "/var",
  "/private",
  "/Applications",
  "/Volumes",
  "/dev",
  "/cores",
];

/** True if `p` is one of the protected roots exactly, or the home dir itself. */
export function isProtectedPath(p: string, home: string = homedir()): boolean {
  const n = normalize(p).replace(/\/+$/, "") || "/";
  if (n === normalize(home).replace(/\/+$/, "")) return true;
  if (PROTECTED_ROOTS.includes(n)) return true;
  // Anything directly inside the system trees (not under /Users) is also off-limits.
  for (const root of ["/System", "/usr", "/bin", "/sbin", "/etc", "/private/etc", "/dev", "/Library"]) {
    if (isWithin(root, n)) return true;
  }
  return false;
}

/**
 * Paths inside the home dir that an auto-approved write/move must never touch:
 * JARVIS's own data dir (secret key + DB), ~/Library (LaunchAgents = persistence),
 * credential dirs, and any dotfile/dot-directory directly under the home (shell
 * rc files, ~/.ssh, ~/.aws, ~/.config, ...). The policy layer cannot see paths,
 * so the connector refuses; the user can still do it deliberately via
 * run_command, which asks for approval.
 */
export function isSensitiveUserPath(p: string, opts: { home?: string; dataDir?: string | null } = {}): boolean {
  const home = normalize(opts.home ?? homedir()).replace(/\/+$/, "");
  const n = normalize(p).replace(/\/+$/, "") || "/";
  if (opts.dataDir && isWithin(normalize(opts.dataDir), n)) return true;
  if (isWithin(home + "/Library", n)) return true;
  if (n.startsWith(home + sep)) {
    const first = n.slice(home.length + 1).split(sep)[0] ?? "";
    if (first.startsWith(".")) return true;
  }
  return false;
}

/** Human-readable byte size (1 decimal, binary units). */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "?";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}
