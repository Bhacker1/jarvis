import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ConnectorContext, ToolContext } from "@jarvis/core";
import { resolveSecretRefs, validateServerConfig } from "../client";
import { mapMcpContentBlock, mapMcpResult, normalizeImageType, normalizeInputSchema } from "../content";
import { createMcpConnector, describeParams, listMcpTools, type McpTool } from "../index";
import { mcpToolName, sanitizeSegment, sanitizeServerId, splitMcpToolName, uniqueToolNames } from "../names";

describe("tool-name sanitising", () => {
  test("plain names are lossless", () => {
    expect(mcpToolName("github", "list_issues")).toBe("mcp__github__list_issues");
    expect(mcpToolName("fs", "read-file")).toBe("mcp__fs__read-file");
  });
  test("illegal characters are replaced and hashed", () => {
    const n = mcpToolName("my server", "weird.name/With Spaces");
    expect(n).toMatch(/^mcp__my_server__weird_name_With_Spaces_[0-9a-f]{6}$/);
    expect(n.length).toBeLessThanOrEqual(64);
  });
  test("long names are truncated to 64 with a hash", () => {
    const long = "a".repeat(100);
    const n = mcpToolName("srv", long);
    expect(n.length).toBeLessThanOrEqual(64);
    expect(n.startsWith("mcp__srv__aaaa")).toBe(true);
    expect(n).toMatch(/_[0-9a-f]{6}$/);
    const n2 = mcpToolName("srv", "a".repeat(100) + "b");
    expect(n2).not.toBe(n);
  });
  test("server id sanitising never contains double underscores", () => {
    expect(sanitizeServerId("my__server")).toBe("my_server");
    expect(sanitizeServerId("!!!")).toBe("server");
    expect(sanitizeSegment("")).toBe("x");
  });
  test("collisions get numeric suffixes", () => {
    const m = uniqueToolNames("s", ["a b", "a_b", "a-b"]);
    expect(new Set(m.values()).size).toBe(3);
    for (const v of m.values()) expect(v.length).toBeLessThanOrEqual(64);
  });
  test("very long server ids still fit", () => {
    const n = mcpToolName("x".repeat(80), "tool");
    expect(n.length).toBeLessThanOrEqual(64);
    expect(n.startsWith("mcp__")).toBe(true);
  });
  test("split", () => {
    expect(splitMcpToolName("mcp__github__list_issues")).toEqual({ serverId: "github", tool: "list_issues" });
    expect(splitMcpToolName("mcp__my_server__a__b")).toEqual({ serverId: "my_server", tool: "a__b" });
    expect(splitMcpToolName("github_list")).toBeNull();
  });
});

describe("MCP content mapping", () => {
  test("text/image/audio/resource/resource_link", () => {
    expect(mapMcpContentBlock({ type: "text", text: "hi" })).toEqual([{ type: "text", text: "hi" }]);
    expect(mapMcpContentBlock({ type: "image", data: "AAAA", mimeType: "image/jpg" })).toEqual([{ type: "image", mediaType: "image/jpeg", dataBase64: "AAAA" }]);
    expect(mapMcpContentBlock({ type: "image", data: "AAAA", mimeType: "image/bmp" })[0]).toMatchObject({ type: "text" });
    expect(mapMcpContentBlock({ type: "audio", data: "AAAA", mimeType: "audio/wav" })[0]!.type).toBe("text");
    expect(mapMcpContentBlock({ type: "resource", resource: { uri: "file:///a.txt", mimeType: "text/plain", text: "body" } })).toEqual([{ type: "text", text: "[resource file:///a.txt (text/plain)]\nbody" }]);
    expect(mapMcpContentBlock({ type: "resource", resource: { uri: "x", mimeType: "application/json", text: '{"a":1}' } })).toEqual([{ type: "json", value: { uri: "x", mimeType: "application/json", data: { a: 1 } } }]);
    expect(mapMcpContentBlock({ type: "resource", resource: { uri: "x", mimeType: "image/png", blob: "AAAA" } })[0]!.type).toBe("image");
    expect(mapMcpContentBlock({ type: "resource_link", uri: "https://x", name: "n", description: "d" })[0]).toEqual({ type: "text", text: '[resource link "n": https://x — d]' });
    expect(mapMcpContentBlock({ type: "custom", x: 1 })).toEqual([{ type: "json", value: { type: "custom", x: 1 } }]);
    expect(normalizeImageType("IMAGE/PNG; charset=binary")).toBe("image/png");
  });
  test("full result: structuredContent, isError, caps, empty", () => {
    const r = mapMcpResult({ content: [{ type: "text", text: "line1\nline2" }], structuredContent: { a: 1 }, isError: false });
    expect(r.isError).toBe(false);
    expect(r.content).toEqual([{ type: "text", text: "line1\nline2" }, { type: "json", value: { a: 1 } }]);
    expect(r.summary).toBe("line1");
    const dup = mapMcpResult({ content: [{ type: "text", text: '{"a":1}' }], structuredContent: { a: 1 } });
    expect(dup.content).toHaveLength(1);
    const err = mapMcpResult({ content: [{ type: "text", text: "boom" }], isError: true });
    expect(err.isError).toBe(true);
    expect(err.summary).toBe("error: boom");
    const empty = mapMcpResult({ content: [] });
    expect(empty.content[0]).toEqual({ type: "text", text: "(no content)" });
    const big = mapMcpResult({ content: [{ type: "text", text: "x".repeat(50_000) }] }, { textCap: 1000 });
    expect((big.content[0] as { text: string }).text.length).toBeLessThanOrEqual(1000);
  });
  test("input schema normalisation + param hint", () => {
    expect(normalizeInputSchema(undefined)).toEqual({ type: "object", properties: {} });
    expect(normalizeInputSchema({ $schema: "x", properties: { a: { type: "string" } }, required: "a" })).toEqual({ type: "object", properties: { a: { type: "string" } } });
    expect(describeParams({ type: "object", properties: { q: { type: "string", description: "Query" }, n: { type: "integer" } }, required: ["q"] })).toBe("q (string, required): Query; n (integer)");
  });
});

describe("server config", () => {
  test("validation", () => {
    expect(validateServerConfig({ id: "a", transport: "stdio", command: "x" })).toEqual([]);
    expect(validateServerConfig({ id: "a", transport: "stdio" })).toEqual(["stdio transport needs `command`"]);
    expect(validateServerConfig({ id: "a", transport: "http", url: "ftp://x" })).toEqual(["url must be http(s)"]);
    expect(validateServerConfig({ id: "bad id", transport: "http" }).length).toBe(2);
    expect(validateServerConfig({ id: "a", transport: "ws" as never })[0]).toContain("unknown transport");
  });
  test("$secret refs", () => {
    const r = resolveSecretRefs({ A: "plain", B: "$secret:github.token", C: "$secret:missing" }, (k) => (k === "github.token" ? "tok" : null));
    expect(r.resolved).toEqual({ A: "plain", B: "tok" });
    expect(r.missing).toEqual(["missing"]);
  });
});

function fakeCtx(): ConnectorContext {
  const settings = new Map<string, unknown>();
  return {
    getSecret: () => null,
    getSetting: <T,>(k: string, f: T) => (settings.has(k) ? (settings.get(k) as T) : f),
    setSetting: (k, v) => void settings.set(k, v),
    dataDir: "/tmp",
    emit() {},
    log() {},
    setInterval: () => () => {},
  };
}

const FIXTURE = join(import.meta.dir, "fixtures", "echo-server.ts");
const server = { id: "echo", name: "Echo fixture", transport: "stdio" as const, command: process.execPath, args: ["run", FIXTURE], connectTimeoutMs: 15_000 };
const connector = createMcpConnector({ server });

afterAll(async () => {
  await connector.close();
});

describe("createMcpConnector against a real stdio server", () => {
  test("tools() is empty before discovery, status connects and discovers", async () => {
    const ctx = fakeCtx();
    expect(connector.id).toBe("mcp_echo");
    expect(connector.category).toBe("meta");
    expect(connector.tools(ctx)).toEqual([]);
    const st = await connector.status(ctx);
    expect(st.state).toBe("ready");
    expect(st.detail).toContain("echo-fixture 1.2.3");
    expect(st.detail).toContain("3 tool(s)");
    const tools = connector.tools(ctx) as McpTool[];
    const names = tools.map((t) => t.name).sort();
    expect(names).toHaveLength(3);
    expect(names.slice(0, 2)).toEqual(["mcp__echo__echo", "mcp__echo__fail"]);
    expect(names[2]).toMatch(/^mcp__echo__weird_name_With_Spaces_[0-9a-f]{6}$/);
    for (const t of tools) {
      expect(t.risk).toBe("write");
      expect(t.jsonSchemaOverride.type).toBe("object");
      expect(t.mcp.serverId).toBe("echo");
    }
    const echo = tools.find((t) => t.name === "mcp__echo__echo")!;
    expect(echo.jsonSchemaOverride.properties).toHaveProperty("text");
    expect(echo.description).toContain("text (string, required)");
    expect(echo.inputSchema.safeParse({ anything: 1 }).success).toBe(true);
  }, 20_000);

  test("calls map content, errors and structured data", async () => {
    const ctx = fakeCtx();
    await connector.discover(ctx);
    const tools = connector.tools(ctx) as McpTool[];
    const toolCtx: ToolContext = { ...ctx, actor: { kind: "system" }, callTool: async () => ({ content: [] }) };
    const echo = tools.find((t) => t.name === "mcp__echo__echo")!;
    const r1 = await echo.run(toolCtx, { text: "hello", upper: true });
    expect(r1.isError).toBe(false);
    expect(r1.content).toEqual([{ type: "text", text: "HELLO" }]);
    const weird = tools.find((t) => t.mcp.toolName === "weird.name/With Spaces")!;
    const r2 = await weird.run(toolCtx, {});
    expect(r2.content[0]).toEqual({ type: "text", text: "pixel" });
    expect(r2.content[1]).toEqual({ type: "image", mediaType: "image/png", dataBase64: "iVBORw0KGgo=" });
    expect(r2.content[2]).toEqual({ type: "json", value: { ok: true, n: 1 } });
    const fail = tools.find((t) => t.name === "mcp__echo__fail")!;
    const r3 = await fail.run(toolCtx, {});
    expect(r3.isError).toBe(true);
    expect(r3.summary).toBe("error: boom");
    const bad = await echo.run(toolCtx, { upper: true });
    expect(bad.isError).toBe(true); // server-side validation failure → error result, not a throw
  }, 20_000);

  test("selfTest reports tools", async () => {
    const st = await connector.selfTest!(fakeCtx());
    expect(st.ok).toBe(true);
    expect(st.detail).toContain("echo");
  }, 20_000);
});

describe("listMcpTools (one-shot)", () => {
  test("discovers and disconnects", async () => {
    const r = await listMcpTools(server);
    expect(r.ok).toBe(true);
    expect(r.serverInfo?.name).toBe("echo-fixture");
    expect(r.tools.map((t) => t.registryName)).toContain("mcp__echo__echo");
  }, 20_000);
  test("missing binary → needs_setup status and failed one-shot", async () => {
    const r = await listMcpTools({ id: "nope", transport: "stdio", command: "definitely-not-a-binary-xyz" });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("not found on PATH");
    const c = createMcpConnector({ server: { id: "nope", transport: "stdio", command: "definitely-not-a-binary-xyz" } });
    const st = await c.status(fakeCtx());
    expect(st.state).toBe("needs_setup");
    expect(st.missing).toEqual(["definitely-not-a-binary-xyz"]);
    await c.close();
  });
  test("invalid config → error status", async () => {
    const c = createMcpConnector({ server: { id: "x", transport: "http" } });
    const st = await c.status(fakeCtx());
    expect(st.state).toBe("error");
    expect(st.detail).toContain("needs `url`");
  });
  test("unreachable http server → error status with timeout/connection detail", async () => {
    const c = createMcpConnector({ server: { id: "dead", transport: "http", url: "http://127.0.0.1:1/mcp", connectTimeoutMs: 3000 } });
    const st = await c.status(fakeCtx());
    expect(st.state).toBe("error");
    expect(st.detail).toContain("could not connect");
    await c.close();
  }, 10_000);
});
