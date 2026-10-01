// tailscale connector — tailnet status and devices via `tailscale status --json`.
// Read-only (no `tailscale up/down`).
import { z } from "zod/v4";
import type { Connector, Tool } from "@jarvis/core";
import { capList, clampInt, defineTool, describeRun, errorResult, jsonResult, parseJsonSafe, resolveShellWrapper, runCmdDeadline, which } from "../_util/dev-common";

/** Known macOS locations of the CLI when it is not on PATH (App Store / standalone builds). */
const MAC_CANDIDATES = ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"];

/**
 * Real CLI path. `/usr/local/bin/tailscale` on macOS is a `#!/bin/sh` wrapper that
 * execs the app-bundle binary; we resolve through it so a timeout kill hits the
 * actual process (otherwise the orphan keeps the pipe open).
 */
export function tailscaleBin(): string | null {
  const found = which("tailscale") ?? MAC_CANDIDATES.map((p) => which(p)).find((p): p is string => Boolean(p)) ?? null;
  return resolveShellWrapper(found);
}

export interface TsPeer {
  hostname: string;
  dnsName: string;
  os: string;
  ips: string[];
  online: boolean;
  lastSeen: string | null;
  isSelf: boolean;
  exitNode: boolean;
  exitNodeOption: boolean;
  tags: string[];
}

export interface TsStatus {
  backendState: string;
  self: TsPeer | null;
  peers: TsPeer[];
  magicDnsSuffix: string | null;
  tailnet: string | null;
  health: string[];
}

type Rec = Record<string, unknown>;

function shapePeer(p: Rec, isSelf: boolean): TsPeer {
  return {
    hostname: String(p.HostName ?? ""),
    dnsName: String(p.DNSName ?? "").replace(/\.$/, ""),
    os: String(p.OS ?? ""),
    ips: Array.isArray(p.TailscaleIPs) ? (p.TailscaleIPs as unknown[]).map(String) : [],
    online: Boolean(p.Online),
    lastSeen: typeof p.LastSeen === "string" && !p.LastSeen.startsWith("0001-") ? p.LastSeen : null,
    isSelf,
    exitNode: Boolean(p.ExitNode),
    exitNodeOption: Boolean(p.ExitNodeOption),
    tags: Array.isArray(p.Tags) ? (p.Tags as unknown[]).map(String) : [],
  };
}

/** Parse `tailscale status --json` (pure). */
export function parseTailscaleStatus(json: unknown): TsStatus {
  const j = (json ?? {}) as Rec;
  const self = j.Self && typeof j.Self === "object" ? shapePeer(j.Self as Rec, true) : null;
  const peersMap = (j.Peer ?? {}) as Record<string, Rec>;
  const peers = Object.values(peersMap)
    .map((p) => shapePeer(p, false))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.hostname.localeCompare(b.hostname));
  const cur = (j.CurrentTailnet ?? {}) as Rec;
  return {
    backendState: String(j.BackendState ?? "Unknown"),
    self,
    peers,
    magicDnsSuffix: typeof j.MagicDNSSuffix === "string" ? j.MagicDNSSuffix : typeof cur.MagicDNSSuffix === "string" ? cur.MagicDNSSuffix : null,
    tailnet: typeof cur.Name === "string" ? cur.Name : null,
    health: Array.isArray(j.Health) ? (j.Health as unknown[]).map(String) : [],
  };
}

async function status(signal?: AbortSignal): Promise<TsStatus> {
  const bin = tailscaleBin();
  if (!bin) throw new Error("tailscale CLI not found — install Tailscale (https://tailscale.com/download/mac) or `brew install tailscale`.");
  const r = await runCmdDeadline([bin, "status", "--json"], { timeoutMs: 8_000, signal });
  if (r.timedOut) throw new Error("tailscale status did not answer within 8 s — is the Tailscale app running and connected? Open it from the menu bar (or `tailscale up`).");
  if (r.exitCode !== 0) throw new Error(describeRun(r, { label: "tailscale status failed", max: 1500 }));
  const json = parseJsonSafe(r.stdout);
  if (json === undefined) throw new Error("tailscale status returned non-JSON output");
  return parseTailscaleStatus(json);
}

function statusTool(): Tool {
  return defineTool({
    name: "tailscale_status",
    description: "Tailscale status of this Mac: backend state (Running/Stopped/NeedsLogin), tailnet name, this device's tailnet IPs and DNS name, exit node, and health warnings. Read-only.",
    inputSchema: z.object({}),
    risk: "read",
    async run(ctx) {
      const s = await status(ctx.signal);
      return jsonResult({ backendState: s.backendState, tailnet: s.tailnet, magicDnsSuffix: s.magicDnsSuffix, self: s.self, peersOnline: s.peers.filter((p) => p.online).length, peersTotal: s.peers.length, health: s.health }, `${s.backendState}${s.self ? ` — ${s.self.dnsName || s.self.hostname} ${s.self.ips[0] ?? ""}` : ""}`);
    },
  });
}

function devicesTool(): Tool {
  return defineTool({
    name: "tailscale_devices",
    description: "List devices (peers) on the tailnet with hostname, MagicDNS name, OS, tailnet IPs, online/offline and last-seen time. Read-only.",
    inputSchema: z.object({
      onlineOnly: z.boolean().optional().describe("Only devices currently online."),
      search: z.string().optional().describe("Filter by hostname/DNS name substring."),
      limit: z.number().int().min(1).max(200).optional().describe("Max devices (default 50)."),
    }),
    risk: "read",
    async run(ctx, input) {
      const s = await status(ctx.signal);
      let peers = s.peers;
      if (input.onlineOnly) peers = peers.filter((p) => p.online);
      if (input.search) {
        const q = input.search.toLowerCase();
        peers = peers.filter((p) => p.hostname.toLowerCase().includes(q) || p.dnsName.toLowerCase().includes(q));
      }
      const { items, truncated } = capList(peers, clampInt(input.limit, 50, 1, 200));
      return jsonResult({ devices: items, total: peers.length, truncated, self: s.self ? { hostname: s.self.hostname, dnsName: s.self.dnsName, ips: s.self.ips } : null }, `${peers.length} device(s), ${peers.filter((p) => p.online).length} online`);
    },
  });
}

function ipTool(): Tool {
  return defineTool({
    name: "tailscale_ip",
    description: "This Mac's Tailscale IPv4/IPv6 addresses and MagicDNS name — what to use to reach the JARVIS daemon from the iPhone. Read-only.",
    inputSchema: z.object({}),
    risk: "read",
    async run(ctx) {
      const s = await status(ctx.signal);
      if (!s.self) return errorResult(`Tailscale is ${s.backendState}; no self node reported.`);
      const ipv4 = s.self.ips.find((ip) => ip.includes(".")) ?? null;
      const ipv6 = s.self.ips.find((ip) => ip.includes(":")) ?? null;
      return jsonResult({ ipv4, ipv6, dnsName: s.self.dnsName, hostname: s.self.hostname, backendState: s.backendState }, `${ipv4 ?? ipv6 ?? "no ip"} (${s.self.dnsName || s.self.hostname})`);
    },
  });
}

export const tailscaleConnector: Connector = {
  id: "tailscale",
  name: "Tailscale",
  category: "home",
  description: "Tailnet status, devices and this Mac's tailnet addresses via the Tailscale CLI. Read-only.",
  icon: "network",
  requirements: [{ key: "tailscale", label: "Tailscale app / CLI", kind: "binary", help: "Install from https://tailscale.com/download/mac (the app bundles the CLI) or `brew install tailscale`." }],
  async status() {
    const bin = tailscaleBin();
    if (!bin) return { state: "unavailable", detail: "tailscale CLI not found (install the Tailscale app or `brew install tailscale`).", missing: ["tailscale"] };
    try {
      const s = await status();
      if (s.backendState !== "Running") return { state: "error", detail: `tailscale is ${s.backendState}${s.backendState === "NeedsLogin" ? " — log in from the Tailscale menu bar app" : ""}` };
      return { state: "ready", detail: `${s.backendState}; ${s.self?.dnsName || s.self?.hostname || "self"} ${s.self?.ips[0] ?? ""}; ${s.peers.filter((p) => p.online).length}/${s.peers.length} peers online` };
    } catch (e) {
      return { state: "error", detail: (e as Error).message };
    }
  },
  tools() {
    return [statusTool(), devicesTool(), ipTool()];
  },
  async selfTest() {
    const started = Date.now();
    try {
      const s = await status();
      return { ok: s.backendState === "Running", detail: `${s.backendState}; ${s.peers.length} peer(s)`, durationMs: Date.now() - started };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - started };
    }
  },
};
