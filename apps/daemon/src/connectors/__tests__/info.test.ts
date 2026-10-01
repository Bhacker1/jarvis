import { describe, expect, test } from "bun:test";
import { ToolRegistry } from "@jarvis/core";
// `./_fixtures` must be the first project import: it pins the DB to :memory: before anything reaches db/client.
import { makeFakeConnector } from "./_fixtures";
import type { InfoDeps } from "../info";

const { buildConnectorInfo, categorySummaries, requirementConfigured, scrubDetail } = await import("../info");
const { mcpConnectorId, mergeEnv, toServerConfig } = await import("../mcp");

const SECRET_VALUE = "sk-live-SUPERSECRET-9f8e7d6c5b4a3210";

function deps(opts: { secrets?: Record<string, string>; settings?: Record<string, unknown>; overrides?: Record<string, "auto" | "ask" | "deny"> } = {}): InfoDeps {
  return {
    getSecret: (k) => opts.secrets?.[k] ?? null,
    getSetting: <T,>(k: string, fb: T): T => (opts.settings && k in opts.settings ? (opts.settings[k] as T) : fb),
    getPolicyOverride: (name) => opts.overrides?.[name],
    getShellAllowlist: () => [],
  };
}

describe("buildConnectorInfo", () => {
  test("requirement `configured` flags reflect presence and never carry the value", () => {
    const c = makeFakeConnector();
    const d = deps({ secrets: { "fake.token": SECRET_VALUE }, settings: {} });
    const reg = new ToolRegistry();
    const tools = c.tools({} as never);
    reg.registerConnector(c, tools);
    const info = buildConnectorInfo(d, {
      connector: c,
      status: { state: "needs_setup", detail: "Missing fake.workspace", missing: ["fake.workspace"] },
      tools,
      trusted: true,
      eventSources: [{ id: "poll", description: "Fake poller.", running: false }],
      registry: reg,
    });
    const byKey = Object.fromEntries(info.requirements.map((r) => [r.key, r]));
    expect(byKey["fake.token"]!.configured).toBe(true);
    expect(byKey["fake.workspace"]!.configured).toBe(false);
    expect(byKey["fake.login"]!.configured).toBe(false);
    expect(JSON.stringify(info)).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(info)).not.toContain("SUPERSECRET");
    // flat mirror + nested status both present
    expect(info.state).toBe("needs_setup");
    expect(info.status.state).toBe("needs_setup");
    expect(info.missing).toEqual(["fake.workspace"]);
    expect(info.toolCount).toBe(3);
    expect(info.oauth).toBe(true);
    expect(info.host).toBe(false);
  });

  test("tool rows carry effective policy: risk defaults, overrides, untrusted → ask", () => {
    const c = makeFakeConnector();
    const tools = c.tools({} as never);
    const trusted = buildConnectorInfo(deps({ overrides: { fake_send: "auto" } }), { connector: c, status: { state: "ready" }, tools, trusted: true, eventSources: [], registry: null });
    const rows = Object.fromEntries(trusted.tools!.map((t) => [t.name, t]));
    expect(rows.fake_read!.policy).toBe("auto");
    expect(rows.fake_send!.policy).toBe("auto"); // override wins over send→ask
    expect(rows.fake_send!.policyOverridden).toBe(true);
    expect(rows.fake_hidden!.hidden).toBe(true);
    expect(rows.fake_read!.inputSchema).toEqual({ type: "object", properties: {} }); // no registry → placeholder

    const untrusted = buildConnectorInfo(deps(), { connector: c, status: { state: "ready" }, tools, trusted: false, eventSources: [], registry: null });
    const u = Object.fromEntries(untrusted.tools!.map((t) => [t.name, t]));
    expect(u.fake_read!.policy).toBe("ask");
    expect(untrusted.trusted).toBe(false);
  });

  test("permission/binary requirements use the status missing list", () => {
    const d = deps();
    const req = { key: "claude", label: "claude CLI", kind: "binary" as const };
    expect(requirementConfigured(d, "claude_code", req, { state: "needs_setup", missing: ["claude"] })).toBe(false);
    expect(requirementConfigured(d, "claude_code", req, { state: "ready" })).toBe(true);
    expect(requirementConfigured(d, "claude_code", req, null)).toBe(false);
  });

  test("oauth requirement consults the host check first", () => {
    const d: InfoDeps = { ...deps(), isOauthConfigured: (id, key) => (id === "google" && key === "google_refresh_token" ? true : undefined) };
    expect(requirementConfigured(d, "google", { key: "google_refresh_token", label: "", kind: "oauth" }, null)).toBe(true);
    expect(requirementConfigured(d, "spotify", { key: "spotify.refreshToken", label: "", kind: "oauth" }, null)).toBe(false);
  });
});

describe("categorySummaries", () => {
  test("counts totals + ready per category in catalogue order", () => {
    const rows = categorySummaries([
      { category: "web", state: "ready" },
      { category: "web", state: "needs_setup" },
      { category: "meta", state: "ready" },
      { category: "google", state: "error" },
    ]);
    expect(rows.map((r) => r.id)).toEqual(["meta", "google", "web"]);
    expect(rows.find((r) => r.id === "web")).toEqual({ id: "web", label: "Web", count: 2, ready: 1 });
    expect(rows.find((r) => r.id === "google")!.ready).toBe(0);
  });
});

describe("scrubDetail", () => {
  test("redacts token-looking substrings", () => {
    expect(scrubDetail(`bad key ${SECRET_VALUE} rejected`)).not.toContain("SUPERSECRET");
    expect(scrubDetail("Telegram token 123456789:AAHfakefakefakefakefakefakefakefake12 invalid")).toContain("[redacted]");
    expect(scrubDetail("plain detail")).toBe("plain detail");
    expect(scrubDetail(undefined)).toBeUndefined();
  });
});

describe("mcp helpers", () => {
  test("connector ids are registry-safe", () => {
    expect(mcpConnectorId("GitHub")).toBe("mcp_github");
    expect(mcpConnectorId("my.server")).toBe("mcp_my_server");
  });

  test("toServerConfig maps the row and keeps the name as the tool prefix id", () => {
    const cfg = toServerConfig({ id: "db1", name: "fs", transport: "stdio", command: "npx", args: ["-y", "x"], url: null, env: { A: "1" }, trusted: true, enabled: true, createdAt: 0 });
    expect(cfg.id).toBe("fs");
    expect(cfg.command).toBe("npx");
    expect(cfg.url).toBeUndefined();
    expect(cfg.trusted).toBe(true);
  });

  test("mergeEnv keeps stored values behind masks and drops empty keys", () => {
    const existing = { TOKEN: "real-token-value", OTHER: "x" };
    expect(mergeEnv(existing, { TOKEN: "••••ue", OTHER: "", NEW: "y" })).toEqual({ TOKEN: "real-token-value", NEW: "y" });
    expect(mergeEnv(existing, undefined)).toBe(existing);
  });
});
