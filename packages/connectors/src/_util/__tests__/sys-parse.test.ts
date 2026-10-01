import { describe, expect, test } from "bun:test";
import { parseDf, parseHumanSize, parseLoadAvg, parsePmsetBatt, parsePs, parseSsid, parseUptime, parseVmStat } from "../sys-parse";

const VMSTAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    33839.
Pages active:                                 318729.
Pages inactive:                               315205.
Pages speculative:                              2918.
Pages throttled:                                   0.
Pages wired down:                             145981.
Pages purgeable:                               30456.
"Translation faults":                     1234567890.
Pages occupied by compressor:                 200000.
Pages stored in compressor:                   600000.
`;

describe("parseVmStat", () => {
  test("extracts page counts and computes available bytes", () => {
    const v = parseVmStat(VMSTAT);
    expect(v.pageSize).toBe(16384);
    expect(v.pagesFree).toBe(33839);
    expect(v.pagesWired).toBe(145981);
    expect(v.pagesCompressed).toBe(200000);
    expect(v.availableBytes).toBe((33839 + 315205 + 2918 + 30456) * 16384);
    expect(v.usedBytes).toBe((318729 + 145981 + 200000) * 16384);
    expect(v.raw.translation_faults).toBe(1234567890);
  });
  test("throws without a page size", () => {
    expect(() => parseVmStat("garbage")).toThrow();
  });
});

describe("parsePmsetBatt", () => {
  test("laptop discharging", () => {
    const b = parsePmsetBatt(`Now drawing from 'Battery Power'\n -InternalBattery-0 (id=23789667)\t31%; discharging; 2:15 remaining present: true`);
    expect(b).toEqual({ present: true, percent: 31, state: "discharging", timeRemaining: "2:15", powerSource: "Battery Power" });
  });
  test("charging on AC with no estimate", () => {
    const b = parsePmsetBatt(`Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t87%; charging; (no estimate) present: true`);
    expect(b.state).toBe("charging");
    expect(b.percent).toBe(87);
    expect(b.timeRemaining).toBeNull();
  });
  test("charged / AC attached not charging", () => {
    expect(parsePmsetBatt(`Now drawing from 'AC Power'\n -InternalBattery-0\t100%; charged; 0:00 remaining present: true`).state).toBe("charged");
    expect(parsePmsetBatt(`Now drawing from 'AC Power'\n -InternalBattery-0\t80%; AC attached; not charging present: true`).state).toBe("ac_attached");
  });
  test("desktop without battery", () => {
    const b = parsePmsetBatt(`Now drawing from 'AC Power'\n`);
    expect(b.present).toBe(false);
    expect(b.percent).toBeNull();
    expect(b.powerSource).toBe("AC Power");
  });
});

describe("parseDf", () => {
  test("BSD df -h with inode columns", () => {
    const rows = parseDf(`Filesystem        Size    Used   Avail Capacity iused ifree %iused  Mounted on
/dev/disk3s1s1   228Gi    12Gi    24Gi    33%    459k  254M    0%   /
/dev/disk3s5     228Gi   190Gi    24Gi    89%    2.1M  254M    1%   /System/Volumes/Data
map auto_home      0Bi     0Bi     0Bi   100%       0     0  100%   /System/Volumes/Data/home`);
    expect(rows).toHaveLength(3);
    expect(rows[0]!.mountedOn).toBe("/");
    expect(rows[0]!.capacityPercent).toBe(33);
    expect(rows[0]!.availBytes).toBe(24 * 1024 ** 3);
    expect(rows[1]!.mountedOn).toBe("/System/Volumes/Data");
    expect(rows[2]!.filesystem).toBe("map");
  });
  test("df -h without inode columns and mount with spaces", () => {
    const rows = parseDf(`Filesystem   Size  Used Avail Capacity Mounted on
/dev/disk4s1 1.8Ti 1.1Ti 700Gi    62%   /Volumes/My Backup`);
    expect(rows[0]!.mountedOn).toBe("/Volumes/My Backup");
    expect(rows[0]!.capacityPercent).toBe(62);
    expect(rows[0]!.sizeBytes).toBe(Math.round(1.8 * 1024 ** 4));
  });
  test("parseHumanSize", () => {
    expect(parseHumanSize("512Mi")).toBe(512 * 1024 ** 2);
    expect(parseHumanSize("1.5T")).toBe(Math.round(1.5 * 1024 ** 4));
    expect(parseHumanSize("0Bi")).toBe(0);
    expect(parseHumanSize("abc")).toBeNull();
  });
});

describe("parseUptime / load", () => {
  test("days form", () => {
    const u = parseUptime(" 8:30  up 1 day, 22:47, 2 users, load averages: 2.30 2.33 3.13");
    expect(u.uptime).toBe("1 day, 22:47");
    expect(u.users).toBe(2);
    expect(u.load).toEqual([2.3, 2.33, 3.13]);
  });
  test("minutes form", () => {
    const u = parseUptime("10:01  up 45 mins, 1 user, load averages: 1.00 0.50 0.25");
    expect(u.uptime).toBe("45 mins");
    expect(u.users).toBe(1);
  });
  test("parseLoadAvg", () => {
    expect(parseLoadAvg("{ 2.30 2.33 3.13 }")).toEqual([2.3, 2.33, 3.13]);
    expect(parseLoadAvg("")).toBeNull();
  });
});

describe("parsePs", () => {
  test("parses header-less ps rows with spaces in command", () => {
    const rows = parsePs(`  123     1 benimisenti  12.5  3.2 524288 01:02:03 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer
    1     0 root          0.0  0.1   8192 2-03:04:05 /sbin/launchd`);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.pid).toBe(123);
    expect(rows[0]!.rssBytes).toBe(524288 * 1024);
    expect(rows[0]!.command).toContain("Google Chrome --type=renderer");
    expect(rows[1]!.user).toBe("root");
    expect(rows[1]!.elapsed).toBe("2-03:04:05");
  });
});

describe("parseSsid", () => {
  test("ipconfig summary", () => {
    expect(parseSsid("  SSID : HomeNet 5G\n  BSSID : aa:bb")).toBe("HomeNet 5G");
    expect(parseSsid("  SSID : <redacted>")).toBeNull();
  });
  test("networksetup", () => {
    expect(parseSsid("Current Wi-Fi Network: Cafe Wifi")).toBe("Cafe Wifi");
    expect(parseSsid("You are not associated with an AirPort network.")).toBeNull();
  });
});
