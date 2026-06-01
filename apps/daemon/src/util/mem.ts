import os from "node:os";

/**
 * "Available" memory in bytes. On macOS `os.freemem()` is misleading because it
 * excludes inactive/purgeable pages that the kernel reclaims on demand, so it
 * reports a tiny number even with gigabytes effectively free. We parse `vm_stat`
 * (free + inactive + speculative + purgeable) for a realistic figure.
 */
export function availableMemBytes(): number {
  if (process.platform !== "darwin") return os.freemem();
  try {
    const out = Bun.spawnSync(["vm_stat"]).stdout.toString();
    const sizeMatch = /page size of (\d+)/.exec(out);
    const pageSize = sizeMatch ? parseInt(sizeMatch[1], 10) : 16384;
    const get = (label: string) => {
      const m = new RegExp(`${label}:\\s+(\\d+)`).exec(out);
      return m ? parseInt(m[1], 10) : 0;
    };
    const pages =
      get("Pages free") +
      get("Pages inactive") +
      get("Pages speculative") +
      get("Pages purgeable");
    const bytes = pages * pageSize;
    return bytes > 0 ? bytes : os.freemem();
  } catch {
    return os.freemem();
  }
}
