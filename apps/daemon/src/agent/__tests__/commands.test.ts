import { describe, expect, test } from "bun:test";
import { formatMinutes, parseChannelCommand, splitForChannel } from "../commands";

describe("parseChannelCommand", () => {
  test("/new, /status, /help", () => {
    expect(parseChannelCommand("/new")).toEqual({ kind: "new" });
    expect(parseChannelCommand("  /NEW ")).toEqual({ kind: "new" });
    expect(parseChannelCommand("/reset")).toEqual({ kind: "new" });
    expect(parseChannelCommand("/status")).toEqual({ kind: "status" });
    expect(parseChannelCommand("/help")).toEqual({ kind: "help" });
  });

  test("approve/deny with a code (upper-cased)", () => {
    expect(parseChannelCommand("approve 7k2f")).toEqual({ kind: "approve", code: "7K2F" });
    expect(parseChannelCommand("Approve 7K2F.")).toEqual({ kind: "approve", code: "7K2F" });
    expect(parseChannelCommand("deny ABCD")).toEqual({ kind: "deny", code: "ABCD" });
    expect(parseChannelCommand("/approve ABCD")).toEqual({ kind: "approve", code: "ABCD" });
    // a full approval id also works
    expect(parseChannelCommand("approve appr_01HZX5K3M9ABCDEF")).toEqual({ kind: "approve", code: "APPR_01HZX5K3M9ABCDEF" });
  });

  test("bare yes/no resolve the single pending approval (code null)", () => {
    expect(parseChannelCommand("yes")).toEqual({ kind: "approve", code: null });
    expect(parseChannelCommand("Yes!")).toEqual({ kind: "approve", code: null });
    expect(parseChannelCommand("ok")).toEqual({ kind: "approve", code: null });
    expect(parseChannelCommand("no")).toEqual({ kind: "deny", code: null });
    expect(parseChannelCommand("deny")).toEqual({ kind: "deny", code: null });
  });

  test("approve followed by a sentence is a normal message", () => {
    expect(parseChannelCommand("yes please send it to Bob")).toEqual({ kind: "message", text: "yes please send it to Bob" });
    expect(parseChannelCommand("approve the budget")).toEqual({ kind: "message", text: "approve the budget" });
    expect(parseChannelCommand("no way, that's wrong")).toEqual({ kind: "message", text: "no way, that's wrong" });
  });

  test("/quiet with hours and minutes", () => {
    expect(parseChannelCommand("/quiet 2h")).toEqual({ kind: "quiet", minutes: 120 });
    expect(parseChannelCommand("/quiet 45m")).toEqual({ kind: "quiet", minutes: 45 });
    expect(parseChannelCommand("/quiet 1.5 hours")).toEqual({ kind: "quiet", minutes: 90 });
    expect(parseChannelCommand("/quiet 30")).toEqual({ kind: "quiet", minutes: 1800 }); // bare number = hours
    expect(parseChannelCommand("/quiet")).toEqual({ kind: "quiet", minutes: 60 });
    expect(parseChannelCommand("/quiet 99999h")).toEqual({ kind: "quiet", minutes: 7 * 24 * 60 });
  });

  test("everything else is a message, trimmed", () => {
    expect(parseChannelCommand("  what's on my calendar today?  ")).toEqual({ kind: "message", text: "what's on my calendar today?" });
    expect(parseChannelCommand("")).toEqual({ kind: "message", text: "" });
    expect(parseChannelCommand("/unknown")).toEqual({ kind: "message", text: "/unknown" });
  });
});

describe("formatMinutes + splitForChannel", () => {
  test("formats durations", () => {
    expect(formatMinutes(120)).toBe("2h");
    expect(formatMinutes(45)).toBe("45m");
    expect(formatMinutes(90)).toBe("1h 30m");
  });

  test("splits long text on paragraph boundaries under the cap", () => {
    const para = "a".repeat(1500);
    const text = [para, para, para].join("\n\n");
    const parts = splitForChannel(text, 4000);
    expect(parts.length).toBe(2);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(4000);
    expect(parts[0]).toBe(`${para}\n\n${para}`);
    expect(parts[1]).toBe(para);
  });

  test("short text is returned unchanged", () => {
    expect(splitForChannel("hello", 4000)).toEqual(["hello"]);
  });
});

import { isBillingOrAuthFailure } from "../index";
describe("isBillingOrAuthFailure", () => {
  test("recognises credit/billing/auth failures", () => {
    expect(isBillingOrAuthFailure("Provider error: Anthropic API error 400: Your credit balance is too low to access the Anthropic API.")).toBe(true);
    expect(isBillingOrAuthFailure("Anthropic API error 401: invalid x-api-key")).toBe(true);
    expect(isBillingOrAuthFailure("Anthropic API error 402: payment required")).toBe(true);
    expect(isBillingOrAuthFailure("Your API key has run out of usage credits")).toBe(true);
  });
  test("ignores unrelated failures", () => {
    expect(isBillingOrAuthFailure("Too many strict tools (44).")).toBe(false);
    expect(isBillingOrAuthFailure("Reached the maximum of 40 tool iterations.")).toBe(false);
    expect(isBillingOrAuthFailure(undefined)).toBe(false);
  });
});
