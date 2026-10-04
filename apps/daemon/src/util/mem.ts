import fs from "node:fs";
import os from "node:os";

/**
 * Effective platform. `JARVIS_PLATFORM_OVERRIDE=linux` lets the Linux code paths be
 * exercised on the Mac (deploy/check-linux.sh, unit tests) without a VM.
 */
export function effectivePlatform(env: NodeJS.ProcessEnv = process.env): NodeJS.Platform {
  const o = env.JARVIS_PLATFORM_OVERRIDE?.trim().toLowerCase();
  if (o === "linux" || o === "darwin" || o === "win32") return o;
  return process.platform;
}

/** Parse `/proc/meminfo`; returns MemAvailable in bytes (falls back to MemFree + Buffers + Cached). */
export function parseMemInfo(text: string): number | null {
  const kb = (label: string): number | null => {
    const m = new RegExp(`^${label}:\\s+(\\d+)\\s*kB`, "m").exec(text);
    return m ? parseInt(m[1]!, 10) : null;
  };
  const avail = kb("MemAvailable");
  if (avail !== null) return avail * 1024;
  const free = kb("MemFree");
  if (free === null) return null;
  return (free + (kb("Buffers") ?? 0) + (kb("Cached") ?? 0)) * 1024;
}

/** Parse macOS `vm_stat` output: free + inactive + speculative + purgeable pages. */
export function parseVmStat(out: string): number | null {
  const sizeMatch = /page size of (\d+)/.exec(out);
  const pageSize = sizeMatch ? parseInt(sizeMatch[1]!, 10) : 16384;
  const get = (label: string) => {
    const m = new RegExp(`${label}:\\s+(\\d+)`).exec(out);
    return m ? parseInt(m[1]!, 10) : 0;
  };
  const pages = get("Pages free") + get("Pages inactive") + get("Pages speculative") + get("Pages purgeable");
  const bytes = pages * pageSize;
  return bytes > 0 ? bytes : null;
}

export interface AvailableMemOptions {
  platform?: NodeJS.Platform;
  /** Test seam: reads `/proc/meminfo`. */
  readFile?: (p: string) => string;
  /** Test seam: runs `vm_stat`. */
  vmStat?: () => string;
}

/**
 * "Available" memory in bytes.
 * - Linux: `MemAvailable` from /proc/meminfo (what the kernel can hand out without swapping;
 *   `os.freemem()` only reports MemFree and ignores reclaimable page cache).
 * - macOS: `os.freemem()` is misleading because it excludes inactive/purgeable pages that
 *   the kernel reclaims on demand, so we parse `vm_stat`.
 * - anything else / any failure: `os.freemem()`.
 */
export function availableMemBytes(opts: AvailableMemOptions = {}): number {
  const platform = opts.platform ?? effectivePlatform();
  try {
    if (platform === "linux") {
      const read = opts.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));
      const v = parseMemInfo(read("/proc/meminfo"));
      return v ?? os.freemem();
    }
    if (platform === "darwin") {
      const run = opts.vmStat ?? (() => Bun.spawnSync(["vm_stat"]).stdout.toString());
      return parseVmStat(run()) ?? os.freemem();
    }
  } catch {
    /* fall through */
  }
  return os.freemem();
}
