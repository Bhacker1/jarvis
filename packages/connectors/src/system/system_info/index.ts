// system_info connector — battery, disk, memory, uptime, Wi-Fi, CPU load. Also a
// Pulse event source: battery low, disk low, memory pressure (spec §7).
import { z } from "zod/v4";
import { hostname, cpus, arch, release } from "node:os";
import type { Connector, EventSource, JarvisEventInput } from "@jarvis/core";
import { runCmd } from "../../_util/sys-exec";
import { parseDf, parseLoadAvg, parsePmsetBatt, parseSsid, parseUptime, parseVmStat, type BatteryInfo, type DiskInfo, type VmStatInfo } from "../../_util/sys-parse";
import { formatBytes } from "../../_util/sys-paths";
import { defineTool, jsonResult, textResult } from "../../_util/sys-result";
import { macStatus } from "../../_util/sys-apple";

const Input = z.object({
  sections: z
    .array(z.enum(["battery", "disk", "memory", "uptime", "wifi", "cpu", "host"]))
    .optional()
    .describe("Which sections to include (default: all). Pick a subset for a quicker, shorter answer."),
  format: z.enum(["text", "json"]).default("text").describe("text = compact human summary (default); json = structured values."),
});

export interface SystemSnapshot {
  host?: { hostname: string; macos: string; arch: string; cpuModel: string; cores: number };
  battery?: BatteryInfo;
  disk?: DiskInfo[];
  memory?: { totalBytes: number; availableBytes: number; usedBytes: number; pressure: "normal" | "warn" | "critical"; swapUsed: string | null };
  uptime?: ReturnType<typeof parseUptime>;
  wifi?: { ssid: string | null; interface: string; note?: string };
  cpu?: { load1: number; load5: number; load15: number; cores: number };
}

async function getBattery(): Promise<BatteryInfo> {
  const r = await runCmd(["pmset", "-g", "batt"], { timeoutMs: 8000 });
  return parsePmsetBatt(r.stdout);
}

async function getDisk(): Promise<DiskInfo[]> {
  const r = await runCmd(["df", "-h"], { timeoutMs: 8000 });
  // Keep real volumes only (skip devfs, map auto_home, system snapshot duplicates).
  return parseDf(r.stdout).filter((d) => d.filesystem.startsWith("/dev/") && (!d.mountedOn.startsWith("/System/Volumes/") || d.mountedOn === "/System/Volumes/Data"));
}

async function getMemory(): Promise<NonNullable<SystemSnapshot["memory"]>> {
  const [vm, total, swap, pressure] = await Promise.all([
    runCmd(["vm_stat"], { timeoutMs: 8000 }),
    runCmd(["sysctl", "-n", "hw.memsize"], { timeoutMs: 8000 }),
    runCmd(["sysctl", "-n", "vm.swapusage"], { timeoutMs: 8000 }),
    runCmd(["sysctl", "-n", "kern.memorystatus_vm_pressure_level"], { timeoutMs: 8000 }),
  ]);
  let v: VmStatInfo | null = null;
  try {
    v = parseVmStat(vm.stdout);
  } catch {
    v = null;
  }
  const totalBytes = Number(total.stdout.trim()) || 0;
  const availableBytes = v?.availableBytes ?? 0;
  const lvl = Number(pressure.stdout.trim());
  // 1 = normal, 2 = warn, 4 = critical (kern.memorystatus_vm_pressure_level)
  let p: "normal" | "warn" | "critical" = lvl >= 4 ? "critical" : lvl >= 2 ? "warn" : "normal";
  if (!Number.isFinite(lvl) && totalBytes) p = availableBytes / totalBytes < 0.08 ? "critical" : availableBytes / totalBytes < 0.15 ? "warn" : "normal";
  const swapUsed = /used = ([\d.]+[KMG])/.exec(swap.stdout)?.[1] ?? null;
  return { totalBytes, availableBytes, usedBytes: v?.usedBytes ?? Math.max(0, totalBytes - availableBytes), pressure: p, swapUsed };
}

async function getWifi(): Promise<NonNullable<SystemSnapshot["wifi"]>> {
  // Find the Wi-Fi interface name first (usually en0, but not always).
  const hw = await runCmd(["networksetup", "-listallhardwareports"], { timeoutMs: 8000 });
  const m = /Hardware Port: Wi-Fi\s*\nDevice: (\w+)/.exec(hw.stdout);
  const iface = m?.[1] ?? "en0";
  const a = await runCmd(["ipconfig", "getsummary", iface], { timeoutMs: 8000 });
  let ssid = parseSsid(a.stdout);
  if (!ssid) {
    const b = await runCmd(["networksetup", "-getairportnetwork", iface], { timeoutMs: 8000 });
    ssid = parseSsid(b.stdout);
  }
  const connected = /Current Wi-Fi Network|SSID/.test(a.stdout) && !/not associated/i.test(a.stdout);
  return {
    ssid,
    interface: iface,
    note: ssid ? undefined : connected ? "Wi-Fi connected but macOS redacts the SSID for processes without Location Services permission." : "Not connected to Wi-Fi (or interface down).",
  };
}

async function getCpu(): Promise<NonNullable<SystemSnapshot["cpu"]>> {
  const r = await runCmd(["sysctl", "-n", "vm.loadavg"], { timeoutMs: 8000 });
  const l = parseLoadAvg(r.stdout) ?? [0, 0, 0];
  return { load1: l[0], load5: l[1], load15: l[2], cores: cpus().length };
}

function getHost(): NonNullable<SystemSnapshot["host"]> {
  return { hostname: hostname(), macos: `Darwin ${release()}`, arch: arch(), cpuModel: cpus()[0]?.model ?? "unknown", cores: cpus().length };
}

export async function snapshot(sections?: readonly string[]): Promise<SystemSnapshot> {
  const want = (s: string) => !sections || sections.includes(s);
  const out: SystemSnapshot = {};
  const jobs: Promise<void>[] = [];
  if (want("host")) out.host = getHost();
  if (want("battery")) jobs.push(getBattery().then((b) => void (out.battery = b)));
  if (want("disk")) jobs.push(getDisk().then((d) => void (out.disk = d)));
  if (want("memory")) jobs.push(getMemory().then((m) => void (out.memory = m)));
  if (want("uptime")) jobs.push(runCmd(["uptime"], { timeoutMs: 8000 }).then((r) => void (out.uptime = parseUptime(r.stdout))));
  if (want("wifi")) jobs.push(getWifi().then((w) => void (out.wifi = w)));
  if (want("cpu")) jobs.push(getCpu().then((c) => void (out.cpu = c)));
  await Promise.allSettled(jobs);
  return out;
}

export function renderSnapshot(s: SystemSnapshot): string {
  const lines: string[] = [];
  if (s.host) lines.push(`Host: ${s.host.hostname} · ${s.host.cpuModel} (${s.host.cores} cores, ${s.host.arch}) · macOS kernel ${s.host.macos.replace("Darwin ", "")}`);
  if (s.battery) {
    lines.push(
      s.battery.present
        ? `Battery: ${s.battery.percent ?? "?"}% ${s.battery.state}${s.battery.timeRemaining ? `, ${s.battery.timeRemaining} remaining` : ""} (on ${s.battery.powerSource ?? "?"})`
        : `Power: ${s.battery.powerSource ?? "AC"} (no battery)`,
    );
  }
  if (s.memory) lines.push(`Memory: ${formatBytes(s.memory.availableBytes)} available of ${formatBytes(s.memory.totalBytes)} · pressure ${s.memory.pressure}${s.memory.swapUsed ? ` · swap used ${s.memory.swapUsed}` : ""}`);
  if (s.disk?.length) for (const d of s.disk) lines.push(`Disk ${d.mountedOn}: ${d.avail} free of ${d.size} (${d.capacityPercent}% used)`);
  if (s.cpu) lines.push(`CPU load: ${s.cpu.load1} / ${s.cpu.load5} / ${s.cpu.load15} (1/5/15 min, ${s.cpu.cores} cores)`);
  if (s.uptime) lines.push(`Uptime: ${s.uptime.uptime}`);
  if (s.wifi) lines.push(`Wi-Fi (${s.wifi.interface}): ${s.wifi.ssid ?? s.wifi.note ?? "unknown"}`);
  return lines.join("\n");
}

const LOW_BATTERY_PCT = 15;
const LOW_DISK_BYTES = 10 * 1024 ** 3;

export const systemInfoConnector: Connector = {
  id: "system_info",
  name: "System Info",
  category: "system",
  description: "Battery, disk space, memory, CPU load, uptime and Wi-Fi of this Mac; warns proactively when battery or disk run low.",
  icon: "cpu",
  requirements: [],
  guidance: "Call system_info (optionally with a subset of sections) when the user asks how the Mac is doing, before heavy jobs (check memory pressure — this Mac has 16 GB), or to explain slowness.",
  status: () => macStatus(["pmset", "df", "vm_stat", "sysctl", "uptime"]),
  tools: () => [
    defineTool({
      name: "system_info",
      description: "Report this Mac's battery (percent, charging state, time remaining), disk free space per volume, memory available + pressure, CPU load averages, uptime and Wi-Fi network. Choose `sections` to limit the report; format=json for structured values.",
      inputSchema: Input,
      risk: "read",
      async run(_ctx, input) {
        const s = await snapshot(input.sections);
        if (input.format === "json") return jsonResult(s, "system snapshot");
        return textResult(renderSnapshot(s), s.battery?.present ? `battery ${s.battery.percent}%, ${formatBytes(s.memory?.availableBytes ?? 0)} RAM free` : "system snapshot");
      },
    }),
  ],
  eventSources: (ctx): EventSource[] => [
    {
      id: "system:health",
      description: "Every 5 minutes: battery below 15% while discharging, boot disk under 10 GB free, memory pressure warn/critical.",
      start(emit) {
        let lastBatteryLow = false;
        const tick = async () => {
          try {
            const s = await snapshot(["battery", "disk", "memory"]);
            const b = s.battery;
            if (b?.present && b.percent !== null && b.state === "discharging" && b.percent <= LOW_BATTERY_PCT) {
              if (!lastBatteryLow) {
                emit(ev("system.battery_low", `Battery at ${b.percent}%${b.timeRemaining ? `, about ${b.timeRemaining} left` : ""}`, { percent: b.percent, timeRemaining: b.timeRemaining }, "high", `battery_low:${Math.floor(b.percent / 5) * 5}`));
                lastBatteryLow = true;
              }
            } else lastBatteryLow = false;
            const root = s.disk?.find((d) => d.mountedOn === "/" || d.mountedOn === "/System/Volumes/Data");
            if (root?.availBytes !== null && root?.availBytes !== undefined && root.availBytes < LOW_DISK_BYTES) {
              emit(ev("system.disk_low", `Only ${root.avail} free on the boot disk`, { avail: root.avail, availBytes: root.availBytes, mountedOn: root.mountedOn }, "normal", `disk_low:${Math.floor(root.availBytes / 1e9)}`)); // one event per whole GB lost, not per 0.1 GiB
            }
            if (s.memory && s.memory.pressure !== "normal") {
              emit(ev("system.memory_pressure", `Memory pressure ${s.memory.pressure} (${formatBytes(s.memory.availableBytes)} available)`, { pressure: s.memory.pressure, availableBytes: s.memory.availableBytes }, s.memory.pressure === "critical" ? "high" : "low", `mem_pressure:${s.memory.pressure}`));
            }
          } catch (e) {
            ctx.log("warn", "system:health tick failed", { error: (e as Error).message });
          }
        };
        void tick();
        const stop = ctx.setInterval(() => void tick(), 5 * 60_000);
        return stop;
      },
    },
  ],
  async selfTest() {
    const t0 = Date.now();
    try {
      const s = await snapshot(["battery", "memory", "disk"]);
      const ok = !!s.memory && s.memory.totalBytes > 0 && !!s.disk?.length;
      return { ok, detail: ok ? renderSnapshot(s).split("\n").slice(0, 3).join(" · ") : "Could not read vm_stat/df.", durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
};

function ev(type: string, title: string, data: Record<string, unknown>, urgency: JarvisEventInput["urgency"], fingerprint: string): JarvisEventInput {
  return { type, title, data, source: "system_info", urgency, fingerprint };
}
