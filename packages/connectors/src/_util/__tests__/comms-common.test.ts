import { describe, expect, test } from "bun:test";
import { makeTestCtx } from "../sys-test-ctx";
import { credentialStatus, isoDate, maskId, missingRequirements, plainify, requireSecret, splitText } from "../comms-common";

describe("splitText", () => {
  test("short text is a single chunk; empty gives none", () => {
    expect(splitText("hello", 10)).toEqual(["hello"]);
    expect(splitText("", 10)).toEqual([]);
    expect(splitText("   ", 10)).toEqual([]);
  });
  test("prefers paragraph, then line, then space boundaries and never exceeds the limit", () => {
    const text = "para one line a\npara one line b\n\npara two is here\n\n" + "word ".repeat(50) + "\nlast";
    const chunks = splitText(text, 60);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(60);
    expect(chunks[0]).toBe("para one line a\npara one line b\n\npara two is here");
    expect(chunks[1]!.startsWith("word word")).toBe(true);
    expect(chunks.join(" ").replace(/\s+/g, " ")).toBe(text.replace(/\s+/g, " ").trim());
  });
  test("hard-cuts unbroken text at the limit", () => {
    const chunks = splitText("x".repeat(9001), 4000);
    expect(chunks.map((c) => c.length)).toEqual([4000, 4000, 1001]);
  });
  test("Telegram-size messages split at 4000", () => {
    const paragraphs = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} ${"lorem ipsum ".repeat(20)}`).join("\n\n");
    const chunks = splitText(paragraphs, 4000);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(4000);
      expect(c.startsWith("Paragraph")).toBe(true);
    }
  });
});

describe("credential helpers", () => {
  const reqs = [
    { key: "a.secret", label: "A secret", kind: "secret" as const, help: "get it at example" },
    { key: "a.setting", label: "A setting", kind: "setting" as const },
    { key: "a.opt", label: "Optional", kind: "secret" as const, optional: true },
  ];
  test("needs_setup names each missing key with help; ready when present", () => {
    const { connectorCtx } = makeTestCtx();
    const s = credentialStatus(connectorCtx, reqs);
    expect(s.state).toBe("needs_setup");
    expect(s.missing).toEqual(["a.secret", "a.setting"]);
    expect(s.detail).toContain("get it at example");
    const ok = makeTestCtx({ secrets: { "a.secret": "x" }, settings: { "a.setting": "y" } }).connectorCtx;
    expect(credentialStatus(ok, reqs, "fine").detail).toBe("fine");
    expect(missingRequirements(ok, reqs)).toEqual([]);
  });
  test("settings may stand in for secrets and vice versa; requireSecret throws a hint", () => {
    const ctx = makeTestCtx({ settings: { "a.secret": "from-setting" }, secrets: { "a.setting": "from-secret" } }).connectorCtx;
    expect(missingRequirements(ctx, reqs)).toEqual([]);
    expect(() => requireSecret(makeTestCtx().connectorCtx, "k", "paste it")).toThrow(/Missing secret `k`. paste it/);
  });
});

describe("text helpers", () => {
  test("plainify strips markdown but keeps content", () => {
    expect(plainify("# Title\n\n**bold** and *it* and `code` [link](https://x.y)\n- a\n- b\n```js\nlet a\n```")).toBe("Title\n\nbold and it and code link (https://x.y)\n• a\n• b\nlet a");
    expect(plainify("2 * 3 * 4")).toBe("2 * 3 * 4");
    expect(plainify("snake_case_name stays")).toBe("snake_case_name stays");
  });
  test("maskId and isoDate", () => {
    expect(maskId("123456789")).toBe("•••6789");
    expect(maskId("")).toBe("(none)");
    expect(maskId("ab")).toBe("••••");
    expect(isoDate(new Date("2026-10-01T03:00:00Z"), "UTC")).toBe("2026-10-01");
    expect(isoDate(new Date("2026-10-01T03:00:00Z"), "America/Los_Angeles")).toBe("2026-09-30");
  });
});
