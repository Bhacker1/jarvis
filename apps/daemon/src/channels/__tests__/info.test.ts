import { describe, expect, test } from "bun:test";
import type { ConnectorRequirement } from "@jarvis/core";
import { requestPairing } from "@jarvis/connectors";
import { buildChannelInfo } from "../info";
import { fakeCtx } from "./_fake-ctx";

const SECRET_VALUE = "xoxb-SUPER-SECRET-TOKEN-9f8e7d";
const channel = {
  id: "slack",
  name: "Slack",
  capabilities: { markdown: "light" as const, maxLength: 4000, images: true, inbound: true },
  requirements: [
    { key: "slack.botToken", label: "Bot token", kind: "secret", help: "paste it" },
    { key: "slack.appToken", label: "App token", kind: "secret", optional: true, placeholder: "xapp-…" },
    { key: "permission.full_disk_access", label: "FDA", kind: "permission" },
  ] as ConnectorRequirement[],
};

describe("buildChannelInfo", () => {
  test("includes allowlist, names, pending codes and configured flags — never values", () => {
    const ctx = fakeCtx({ secrets: { "slack.botToken": SECRET_VALUE }, settings: { "channels.slack.allowlist": ["U1", "U2"], "channels.slack.names": { U1: "Beni" } } });
    const req = requestPairing(ctx, "slack", "U9", { name: "Stranger", now: 1_000_000 });
    const info = buildChannelInfo({
      channel,
      status: { state: "ready", detail: "ok" },
      running: true,
      host: false,
      store: ctx,
      isConfigured: (r) => (r.kind === "secret" ? ctx.getSecret(r.key) !== null : undefined),
      now: 1_000_500,
    });
    expect(info.id).toBe("slack");
    expect(info.state).toBe("ready");
    expect(info.status).toEqual({ state: "ready", detail: "ok" });
    expect(info.running).toBe(true);
    expect(info.allowlist).toEqual(["U1", "U2"]);
    expect(info.allowlistEntries).toEqual([{ target: "U1", name: "Beni" }, { target: "U2" }]);
    expect(info.pending).toEqual([{ target: "U9", code: req.code, ts: 1_000_000, name: "Stranger", expiresAt: 1_000_000 + 15 * 60_000 }]);
    expect(info.requirements).toEqual([
      { key: "slack.botToken", label: "Bot token", kind: "secret", help: "paste it", configured: true },
      { key: "slack.appToken", label: "App token", kind: "secret", optional: true, placeholder: "xapp-…", configured: false },
      { key: "permission.full_disk_access", label: "FDA", kind: "permission" },
    ]);
    const json = JSON.stringify(info);
    expect(json).not.toContain(SECRET_VALUE);
    expect(json).not.toContain("SUPER");
  });

  test("expired pending codes are dropped and a throwing probe yields no flag", () => {
    const ctx = fakeCtx();
    requestPairing(ctx, "slack", "U9", { now: 0 });
    const info = buildChannelInfo({
      channel,
      status: { state: "needs_setup", missing: ["slack.botToken"] },
      running: false,
      host: false,
      store: ctx,
      isConfigured: () => {
        throw new Error("probe failed");
      },
      now: 16 * 60_000,
    });
    expect(info.pending).toEqual([]);
    expect(info.missing).toEqual(["slack.botToken"]);
    expect(info.detail).toBeUndefined();
    expect(info.requirements.every((r) => r.configured === undefined)).toBe(true);
  });
});
