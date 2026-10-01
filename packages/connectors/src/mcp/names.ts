// Tool-name derivation for MCP servers (pure, unit-tested).
//
// Registry names must match /^[a-zA-Z0-9_-]+$/ and the Anthropic API caps names at
// 64 chars. MCP tools become `mcp__<serverId>__<toolName>`; both parts are
// sanitised, the tool part is truncated when needed and a short hash is appended
// whenever the mapping is lossy so distinct source names stay distinct.
import { shortHash } from "../_util/dev-common";

export const MCP_TOOL_PREFIX = "mcp";
export const MAX_TOOL_NAME = 64;
const SEP = "__";

/** Replace anything outside [a-zA-Z0-9_-] with `_`, collapse runs, trim edges. Never empty. */
export function sanitizeSegment(s: string, fallback = "x"): string {
  const cleaned = String(s ?? "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/_{3,}/g, "__")
    .replace(/^[_-]+|[_-]+$/g, "");
  return cleaned || fallback;
}

/** Sanitise a server id for use inside tool names (no `__`, so the separator stays unambiguous). */
export function sanitizeServerId(id: string): string {
  return sanitizeSegment(id, "server").replace(/_{2,}/g, "_").slice(0, 24).replace(/[_-]+$/, "") || "server";
}

/** Build `mcp__<server>__<tool>` within MAX_TOOL_NAME, lossless when possible. */
export function mcpToolName(serverId: string, toolName: string, max = MAX_TOOL_NAME): string {
  const server = sanitizeServerId(serverId);
  const prefix = `${MCP_TOOL_PREFIX}${SEP}${server}${SEP}`;
  const rawTool = String(toolName ?? "");
  let tool = sanitizeSegment(rawTool, "tool").replace(/_{2,}/g, "_");
  const lossy = tool !== rawTool;
  const room = max - prefix.length;
  if (room < 8) {
    // Pathologically long server id: fall back to a hash-only tool part.
    return `${prefix.slice(0, max - 9)}${SEP}${shortHash(rawTool).slice(0, 7)}`;
  }
  if (tool.length > room || lossy) {
    const h = shortHash(rawTool).slice(0, 6);
    const keep = Math.max(1, room - h.length - 1);
    tool = `${tool.slice(0, keep).replace(/[_-]+$/, "")}_${h}`;
  }
  return `${prefix}${tool}`.slice(0, max);
}

/** Map a list of source tool names to unique registry names (adds -2, -3… on collision). */
export function uniqueToolNames(serverId: string, toolNames: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const used = new Set<string>();
  for (const src of toolNames) {
    let name = mcpToolName(serverId, src);
    if (used.has(name)) {
      for (let i = 2; i < 1000; i++) {
        const suffix = `-${i}`;
        const cand = `${name.slice(0, MAX_TOOL_NAME - suffix.length)}${suffix}`;
        if (!used.has(cand)) {
          name = cand;
          break;
        }
      }
    }
    used.add(name);
    out.set(src, name);
  }
  return out;
}

/** Inverse-ish helper for UIs: split `mcp__server__tool` into its parts (tool part may be lossy). */
export function splitMcpToolName(name: string): { serverId: string; tool: string } | null {
  const m = new RegExp(`^${MCP_TOOL_PREFIX}${SEP}([a-zA-Z0-9-]+(?:_[a-zA-Z0-9-]+)*)${SEP}(.+)$`).exec(name);
  return m ? { serverId: m[1]!, tool: m[2]! } : null;
}
