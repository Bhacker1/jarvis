import { describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import { ConnectorRegistry, DuplicateConnectorError, DuplicateToolError, InvalidToolError, ToolRegistry, hashSpecs, stableStringify } from "../registry";
import type { Connector, ConnectorContext, Tool } from "../types";

const mkTool = (name: string, extra: Partial<Tool> = {}): Tool => ({
  name,
  description: `Tool ${name}`,
  inputSchema: z.object({ q: z.string().describe("query") }),
  risk: "read",
  run: async () => ({ content: [{ type: "text", text: "ok" }] }),
  ...extra,
});

const ctx: ConnectorContext = {
  getSecret: () => null,
  getSetting: (_k, fb) => fb,
  setSetting: () => {},
  dataDir: "/tmp/jarvis-test",
  emit: () => {},
  log: () => {},
  setInterval: () => () => {},
};

describe("ToolRegistry", () => {
  test("register + get + list sorted deterministically", () => {
    const r = new ToolRegistry();
    r.register(mkTool("zeta")).register(mkTool("alpha")).register(mkTool("mid"));
    expect(r.list().map((t) => t.name)).toEqual(["alpha", "mid", "zeta"]);
    expect(r.get("mid")?.name).toBe("mid");
    expect(r.size).toBe(3);
  });

  test("duplicate names throw DuplicateToolError", () => {
    const r = new ToolRegistry();
    r.register(mkTool("dup"), { connectorId: "a" });
    expect(() => r.register(mkTool("dup"), { connectorId: "b" })).toThrow(DuplicateToolError);
    try {
      r.register(mkTool("dup"), { connectorId: "b" });
    } catch (e) {
      expect((e as Error).message).toContain('"a"');
      expect((e as Error).message).toContain('"b"');
    }
  });

  test("registerConnector is atomic and sets connectorId", () => {
    const r = new ToolRegistry();
    r.register(mkTool("taken"));
    const conn = { id: "gmail", name: "Gmail", guidance: "Use gmail_search before gmail_send." };
    expect(() => r.registerConnector(conn, [mkTool("gmail_search"), mkTool("taken")])).toThrow(DuplicateToolError);
    expect(r.has("gmail_search")).toBe(false); // nothing from the failed call was kept
    const tools = [mkTool("gmail_search"), mkTool("gmail_send", { risk: "send" })];
    r.registerConnector(conn, tools);
    expect(tools[0]!.connectorId).toBe("gmail");
    expect(r.list({ connectorIds: ["gmail"] }).map((t) => t.name)).toEqual(["gmail_search", "gmail_send"]);
    expect(r.unregisterConnector("gmail")).toBe(2);
    expect(r.has("gmail_send")).toBe(false);
  });

  test("invalid tools are rejected with reasons", () => {
    const r = new ToolRegistry();
    expect(() => r.register(mkTool("Bad Name"))).toThrow(InvalidToolError);
    expect(() => r.register(mkTool("nodesc", { description: "  " }))).toThrow(/description/);
    expect(() => r.register(mkTool("notobj", { inputSchema: z.string() as never }))).toThrow(/z\.object/);
  });

  test("visibleOnly hides hidden tools; toProviderSpecs defaults to visible", () => {
    const r = new ToolRegistry();
    r.register(mkTool("pulse_only", { hidden: true })).register(mkTool("open"));
    expect(r.list().map((t) => t.name)).toEqual(["open", "pulse_only"]);
    expect(r.list({ visibleOnly: true }).map((t) => t.name)).toEqual(["open"]);
    expect(r.toProviderSpecs().map((s) => s.name)).toEqual(["open"]);
    expect(r.toProviderSpecs({ visibleOnly: false }).map((s) => s.name)).toEqual(["open", "pulse_only"]);
  });

  test("toProviderSpecs: JSON schema with descriptions, strict flag, stable hash", () => {
    const a = new ToolRegistry();
    a.register(mkTool("b_tool")).register(mkTool("a_tool"));
    const b = new ToolRegistry();
    b.register(mkTool("a_tool")).register(mkTool("b_tool"));
    const specsA = a.toProviderSpecs();
    expect(specsA.map((s) => s.name)).toEqual(["a_tool", "b_tool"]);
    expect(specsA[0]!.inputSchema).toMatchObject({ type: "object", properties: { q: { type: "string", description: "query" } }, required: ["q"], additionalProperties: false });
    expect(specsA[0]!.inputSchema.$schema).toBeUndefined();
    expect(specsA[0]!.strict).toBe(true);
    // Same content, different insertion order → same hash.
    expect(a.hash()).toBe(b.hash());
    expect(a.hash()).toHaveLength(16);
    // Mutation changes the hash and invalidates the cache.
    const before = a.hash();
    a.register(mkTool("c_tool"));
    expect(a.hash()).not.toBe(before);
    expect(a.revision).toBeGreaterThan(0);
    // Spec cache returns the same array instance for the same revision.
    expect(a.toProviderSpecs()).toBe(a.toProviderSpecs());
  });

  test("non-strict-compatible schemas are sent without strict", () => {
    const r = new ToolRegistry();
    r.register(mkTool("loose", { inputSchema: z.object({ n: z.number().min(1).max(5) }) }));
    const [spec] = r.toProviderSpecs();
    expect(spec!.strict).toBeUndefined();
  });

  test("guidance() concatenates connector guidance for connectors with visible tools, sorted", () => {
    const r = new ToolRegistry();
    r.registerConnector({ id: "zulu", name: "Zulu", guidance: "Z guidance" }, [mkTool("zulu_a")]);
    r.registerConnector({ id: "alpha", name: "Alpha", guidance: "A guidance" }, [mkTool("alpha_a")]);
    r.registerConnector({ id: "quiet", name: "Quiet" }, [mkTool("quiet_a")]); // no guidance
    r.registerConnector({ id: "hidden", name: "Hidden", guidance: "never shown" }, [mkTool("hidden_a", { hidden: true })]);
    const g = r.guidance();
    expect(g.indexOf("## Alpha (alpha)")).toBeLessThan(g.indexOf("## Zulu (zulu)"));
    expect(g).toContain("Tools: alpha_a");
    expect(g).not.toContain("Quiet");
    expect(g).not.toContain("never shown");
  });

  test("stableStringify sorts keys; hashSpecs is deterministic", () => {
    expect(stableStringify({ b: 1, a: [{ d: 1, c: 2 }] })).toBe('{"a":[{"c":2,"d":1}],"b":1}');
    expect(hashSpecs([])).toBe(hashSpecs([]));
  });
});

describe("ConnectorRegistry", () => {
  const mkConnector = (id: string, opts: Partial<Connector> = {}): Connector => ({
    id,
    name: id.toUpperCase(),
    category: "web",
    description: `${id} connector`,
    requirements: [],
    status: () => ({ state: "ready" }),
    tools: () => [mkTool(`${id}_a`), mkTool(`${id}_b`)],
    ...opts,
  });

  test("register/duplicate/list order", () => {
    const c = new ConnectorRegistry();
    c.register(mkConnector("web_b")).register(mkConnector("web_a")).register(mkConnector("apple_x", { category: "apple" }));
    expect(() => c.register(mkConnector("web_a"))).toThrow(DuplicateConnectorError);
    expect(c.list().map((x) => x.id)).toEqual(["apple_x", "web_a", "web_b"]);
    expect(c.list({ category: "apple" }).map((x) => x.id)).toEqual(["apple_x"]);
    expect(() => c.register(mkConnector("Bad Id"))).toThrow(TypeError);
  });

  test("status is cached per TTL, errors are contained, needs_setup gets a detail", async () => {
    let t = 1_000;
    let calls = 0;
    const c = new ConnectorRegistry({ statusTtlMs: 100, now: () => t });
    c.register(
      mkConnector("tg", {
        status: () => {
          calls++;
          return { state: "needs_setup", missing: ["telegram.botToken"] };
        },
      }),
    );
    c.register(mkConnector("boom", { status: () => { throw new Error("kaput"); } }));
    const s1 = await c.status("tg", ctx);
    expect(s1).toEqual({ state: "needs_setup", missing: ["telegram.botToken"], detail: "Missing: telegram.botToken" });
    await c.status("tg", ctx);
    expect(calls).toBe(1);
    t += 101;
    await c.status("tg", ctx);
    expect(calls).toBe(2);
    await c.status("tg", ctx, { force: true });
    expect(calls).toBe(3);
    c.invalidateStatus("tg");
    await c.status("tg", ctx);
    expect(calls).toBe(4);
    const bad = await c.status("boom", ctx);
    expect(bad.state).toBe("error");
    expect(bad.detail).toContain("kaput");
    expect((await c.status("nope", ctx)).state).toBe("unavailable");
    const all = await c.statusAll(ctx);
    expect(Object.keys(all).sort()).toEqual(["boom", "tg"]);
  });

  test("activate registers tools into a ToolRegistry; deactivate removes them; re-activate refreshes", () => {
    const c = new ConnectorRegistry();
    const tools = new ToolRegistry();
    c.register(mkConnector("gh"));
    const list = c.activate("gh", ctx, tools);
    expect(list.map((t) => t.name)).toEqual(["gh_a", "gh_b"]);
    expect(tools.list().map((t) => t.name)).toEqual(["gh_a", "gh_b"]);
    expect(tools.get("gh_a")?.connectorId).toBe("gh");
    expect(c.toolsFor("gh")).toHaveLength(2);
    c.activate("gh", ctx, tools); // idempotent, no duplicate throw
    expect(tools.size).toBe(2);
    c.deactivate("gh", tools);
    expect(tools.size).toBe(0);
    expect(c.toolsFor("gh")).toHaveLength(0);
  });

  test("activateAll reports failures without aborting the rest", () => {
    const c = new ConnectorRegistry();
    const tools = new ToolRegistry();
    c.register(mkConnector("ok"));
    c.register(mkConnector("bad", { tools: () => { throw new Error("no tools for you"); } }));
    const res = c.activateAll(ctx, tools);
    expect(res.activated).toEqual(["ok"]);
    expect(res.failed).toEqual([{ id: "bad", error: "no tools for you" }]);
  });

  test("trust flag", () => {
    const c = new ConnectorRegistry();
    c.register(mkConnector("mcp_x"), { trusted: false });
    expect(c.isTrusted("mcp_x")).toBe(false);
    c.setTrusted("mcp_x", true);
    expect(c.isTrusted("mcp_x")).toBe(true);
    expect(c.isTrusted("missing")).toBeUndefined();
  });
});
