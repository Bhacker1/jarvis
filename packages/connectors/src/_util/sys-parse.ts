// Pure parsers for macOS command output (system_info + process connectors).
// Every function takes the raw text and returns structured data; no I/O.

export interface VmStatInfo {
  pageSize: number;
  pagesFree: number;
  pagesActive: number;
  pagesInactive: number;
  pagesSpeculative: number;
  pagesWired: number;
  pagesCompressed: number;
  pagesPurgeable: number;
  /** free + inactive + speculative + purgeable — what macOS can hand out without swapping. */
  availableBytes: number;
  usedBytes: number;
  /** Everything vm_stat reported, keyed by the lower-snake name. */
  raw: Record<string, number>;
}

const VMSTAT_KEYS: Record<string, keyof Omit<VmStatInfo, "pageSize" | "availableBytes" | "usedBytes" | "raw">> = {
  pages_free: "pagesFree",
  pages_active: "pagesActive",
  pages_inactive: "pagesInactive",
  pages_speculative: "pagesSpeculative",
  pages_wired_down: "pagesWired",
  pages_occupied_by_compressor: "pagesCompressed",
  pages_purgeable: "pagesPurgeable",
};

/** Parse `vm_stat` output. Throws if the page size line is missing. */
export function parseVmStat(text: string): VmStatInfo {
  const m = /page size of (\d+) bytes/i.exec(text);
  if (!m) throw new Error("vm_stat: page size not found");
  const pageSize = Number(m[1]);
  const raw: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const mm = /^\s*"?([A-Za-z][A-Za-z \-]+?)"?:\s+(\d+)\.?\s*$/.exec(line);
    if (!mm) continue;
    const key = mm[1]!.trim().toLowerCase().replace(/[\s\-]+/g, "_");
    raw[key] = Number(mm[2]);
  }
  const info: VmStatInfo = {
    pageSize,
    pagesFree: 0,
    pagesActive: 0,
    pagesInactive: 0,
    pagesSpeculative: 0,
    pagesWired: 0,
    pagesCompressed: 0,
    pagesPurgeable: 0,
    availableBytes: 0,
    usedBytes: 0,
    raw,
  };
  for (const [k, prop] of Object.entries(VMSTAT_KEYS)) if (k in raw) info[prop] = raw[k]!;
  info.availableBytes = (info.pagesFree + info.pagesInactive + info.pagesSpeculative + info.pagesPurgeable) * pageSize;
  info.usedBytes = (info.pagesActive + info.pagesWired + info.pagesCompressed) * pageSize;
  return info;
}

export interface BatteryInfo {
  present: boolean;
  /** 0–100, null when no battery (desktop). */
  percent: number | null;
  state: "charging" | "discharging" | "charged" | "finishing" | "ac_attached" | "unknown";
  /** "2:15" style estimate from pmset, when it offers one. */
  timeRemaining: string | null;
  /** "Battery Power" | "AC Power" */
  powerSource: string | null;
}

/** Parse `pmset -g batt`. Never throws; returns present:false for desktops. */
export function parsePmsetBatt(text: string): BatteryInfo {
  const info: BatteryInfo = { present: false, percent: null, state: "unknown", timeRemaining: null, powerSource: null };
  const src = /Now drawing from '([^']+)'/.exec(text);
  if (src) info.powerSource = src[1]!;
  const line = text.split("\n").find((l) => /InternalBattery/.test(l));
  if (!line) return info;
  info.present = !/present:\s*false/i.test(line);
  const pct = /(\d{1,3})%/.exec(line);
  if (pct) info.percent = Math.min(100, Number(pct[1]));
  if (/\bcharged\b/i.test(line)) info.state = "charged";
  else if (/\bfinishing charge\b/i.test(line)) info.state = "finishing";
  else if (/\bdischarging\b/i.test(line)) info.state = "discharging";
  else if (/AC attached|not charging/i.test(line)) info.state = "ac_attached";
  else if (/\bcharging\b/i.test(line)) info.state = "charging";
  const tr = /(\d{1,2}:\d{2}) remaining/.exec(line);
  if (tr) info.timeRemaining = tr[1]!;
  return info;
}

export interface DiskInfo {
  filesystem: string;
  size: string;
  used: string;
  avail: string;
  /** 0–100 */
  capacityPercent: number;
  mountedOn: string;
  /** Bytes parsed from the human-readable column (approximate). */
  availBytes: number | null;
  sizeBytes: number | null;
}

/** Parse a human size like "24Gi", "1.5T", "512Mi", "0Bi" → bytes (binary units). */
export function parseHumanSize(s: string): number | null {
  const m = /^([\d.]+)\s*([KMGTPE]?)(?:i|iB|Bi|B)?$/i.exec(s.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const exp = { "": 0, K: 1, M: 2, G: 3, T: 4, P: 5, E: 6 }[m[2]!.toUpperCase() as "" | "K" | "M" | "G" | "T" | "P" | "E"];
  return Math.round(n * 1024 ** exp);
}

/** Parse `df -h` (BSD format with or without the iused/ifree columns). */
export function parseDf(text: string): DiskInfo[] {
  const lines = text.split("\n").filter((l) => l.trim());
  if (lines.length < 2) return [];
  const out: DiskInfo[] = [];
  for (const line of lines.slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 6) continue;
    // Mount point is everything after the last numeric-ish column; find the Capacity "NN%" col.
    const capIdx = cols.findIndex((c, i) => i >= 4 && /^\d{1,3}%$/.test(c));
    if (capIdx < 4) continue;
    // With iused/ifree/%iused present, mount starts at capIdx+4; otherwise capIdx+1.
    const mountIdx = cols.length > capIdx + 1 && /^\d/.test(cols[capIdx + 1]!) && /^\d{1,3}%$/.test(cols[capIdx + 3] ?? "") ? capIdx + 4 : capIdx + 1;
    const mountedOn = cols.slice(mountIdx).join(" ");
    out.push({
      filesystem: cols[0]!,
      size: cols[1]!,
      used: cols[2]!,
      avail: cols[3]!,
      capacityPercent: Number(cols[capIdx]!.replace("%", "")),
      mountedOn,
      availBytes: parseHumanSize(cols[3]!),
      sizeBytes: parseHumanSize(cols[1]!),
    });
  }
  return out;
}

export interface UptimeInfo {
  /** e.g. "1 day, 22:47" or "3:12" or "45 mins" */
  uptime: string;
  users: number | null;
  load: [number, number, number] | null;
}

/** Parse the `uptime` one-liner. */
export function parseUptime(text: string): UptimeInfo {
  const t = text.trim();
  const upMatch = /up\s+(.+?),\s+(\d+)\s+users?/.exec(t) ?? /up\s+(.+?),\s+load/.exec(t);
  const uptime = upMatch ? upMatch[1]!.trim() : t;
  const usersMatch = /(\d+)\s+users?/.exec(t);
  const load = /load averages?:\s*([\d.]+),?\s+([\d.]+),?\s+([\d.]+)/.exec(t);
  return {
    uptime,
    users: usersMatch ? Number(usersMatch[1]) : null,
    load: load ? [Number(load[1]), Number(load[2]), Number(load[3])] : null,
  };
}

export interface ProcessInfo {
  pid: number;
  ppid: number;
  user: string;
  cpuPercent: number;
  memPercent: number;
  /** Resident set size in bytes. */
  rssBytes: number;
  elapsed: string;
  command: string;
}

/**
 * Parse `ps -axo pid=,ppid=,user=,%cpu=,%mem=,rss=,etime=,command=` output
 * (header-less). rss is in KiB on macOS.
 */
export function parsePs(text: string): ProcessInfo[] {
  const out: ProcessInfo[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    out.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      user: m[3]!,
      cpuPercent: Number(m[4]),
      memPercent: Number(m[5]),
      rssBytes: Number(m[6]) * 1024,
      elapsed: m[7]!,
      command: m[8]!.trim(),
    });
  }
  return out;
}

/** Parse the SSID out of `ipconfig getsummary en0` or `networksetup -getairportnetwork en0`. */
export function parseSsid(text: string): string | null {
  const a = /^\s*SSID\s*:\s*(.+?)\s*$/m.exec(text);
  if (a) {
    const v = a[1]!.trim();
    return v && v !== "<redacted>" ? v : null;
  }
  const b = /Current Wi-Fi Network:\s*(.+?)\s*$/m.exec(text);
  if (b) return b[1]!.trim() || null;
  return null;
}

/** Parse `sysctl -n vm.loadavg` → "{ 2.30 2.33 3.13 }" */
export function parseLoadAvg(text: string): [number, number, number] | null {
  const m = /([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
