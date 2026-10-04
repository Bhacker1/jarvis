import { describe, expect, test } from "bun:test";
import os from "node:os";
import { availableMemBytes, effectivePlatform, parseMemInfo, parseVmStat } from "../mem";

const MEMINFO = `MemTotal:        3989844 kB
MemFree:          212340 kB
MemAvailable:    2899736 kB
Buffers:           98304 kB
Cached:          1834016 kB
SwapTotal:             0 kB
`;

describe("util/mem", () => {
  test("parseMemInfo prefers MemAvailable", () => {
    expect(parseMemInfo(MEMINFO)).toBe(2899736 * 1024);
  });

  test("parseMemInfo falls back to MemFree+Buffers+Cached on old kernels", () => {
    const old = MEMINFO.replace(/^MemAvailable:.*\n/m, "");
    expect(parseMemInfo(old)).toBe((212340 + 98304 + 1834016) * 1024);
    expect(parseMemInfo("garbage")).toBeNull();
  });

  test("parseVmStat sums reclaimable pages", () => {
    const out = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 1000.\nPages inactive: 2000.\nPages speculative: 10.\nPages purgeable: 5.\n";
    expect(parseVmStat(out)).toBe(3015 * 16384);
    expect(parseVmStat("")).toBeNull();
  });

  test("linux path reads /proc/meminfo; unreadable → os.freemem()", () => {
    expect(availableMemBytes({ platform: "linux", readFile: () => MEMINFO })).toBe(2899736 * 1024);
    const v = availableMemBytes({
      platform: "linux",
      readFile: () => {
        throw new Error("ENOENT");
      },
    });
    expect(v).toBeGreaterThan(0);
    expect(typeof v).toBe("number");
  });

  test("darwin path uses vm_stat", () => {
    const out = "Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: 100.\n";
    expect(availableMemBytes({ platform: "darwin", vmStat: () => out })).toBe(100 * 4096);
  });

  test("JARVIS_PLATFORM_OVERRIDE=linux is honoured", () => {
    expect(effectivePlatform({ JARVIS_PLATFORM_OVERRIDE: "linux" })).toBe("linux");
    expect(effectivePlatform({ JARVIS_PLATFORM_OVERRIDE: "plan9" })).toBe(process.platform);
    expect(effectivePlatform({})).toBe(process.platform);
    // With the override on a Mac /proc/meminfo is absent → still a sane number, never a throw.
    const prev = process.env.JARVIS_PLATFORM_OVERRIDE;
    process.env.JARVIS_PLATFORM_OVERRIDE = "linux";
    try {
      const v = availableMemBytes();
      expect(v).toBeGreaterThan(0);
      if (process.platform !== "linux") expect(v).toBe(os.freemem());
    } finally {
      if (prev === undefined) delete process.env.JARVIS_PLATFORM_OVERRIDE;
      else process.env.JARVIS_PLATFORM_OVERRIDE = prev;
    }
  });
});
