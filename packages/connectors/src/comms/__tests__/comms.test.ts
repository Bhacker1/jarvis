import { describe, expect, test } from "bun:test";
import { makeTestCtx, resultText } from "../../_util/sys-test-ctx";
import { commsConnectors } from "..";
import { parseDiscordTarget } from "../discord";
import { explainSlackError } from "../slack";
import { normalizePhone, whatsappFrom, TWILIO_SANDBOX_WA } from "../twilio";
import { readSmtpConfig } from "../email-smtp";
import { addToAllowlist } from "../../channels/pairing";

describe("comms connector contract", () => {
  test("all six connectors need setup when unconfigured, with the exact keys", async () => {
    const { connectorCtx } = makeTestCtx();
    const expected: Record<string, string[]> = {
      telegram: ["telegram.botToken"],
      discord: ["discord.botToken"],
      slack: ["slack.botToken"],
      twilio_sms: ["twilio.accountSid", "twilio.authToken", "twilio.from"],
      whatsapp: ["twilio.accountSid", "twilio.authToken"],
      email_smtp: ["smtp.host", "smtp.port", "smtp.user", "smtp.pass", "smtp.from"],
    };
    expect(commsConnectors.map((c) => c.id)).toEqual(Object.keys(expected));
    for (const c of commsConnectors) {
      const s = await c.status(connectorCtx);
      expect(`${c.id}:${s.state}`).toBe(`${c.id}:needs_setup`);
      expect(s.missing).toEqual(expected[c.id]);
      expect(c.category).toBe("comms");
      for (const t of c.tools(connectorCtx)) expect(t.description.length).toBeGreaterThan(40);
    }
  });
  test("every outbound tool is send-risk; identity lookups are read", () => {
    const { connectorCtx } = makeTestCtx();
    const risks = Object.fromEntries(commsConnectors.flatMap((c) => c.tools(connectorCtx).map((t) => [t.name, t.risk])));
    expect(risks).toEqual({
      telegram_send_message: "send",
      telegram_get_me: "read",
      discord_send_message: "send",
      discord_get_me: "read",
      slack_post_message: "send",
      slack_list_channels: "read",
      slack_search_messages: "read",
      send_sms: "send",
      send_whatsapp: "send",
      send_email: "send",
    });
  });
  test("telegram send refuses unpaired chats and explains pairing; ready status counts paired chats", async () => {
    const { connectorCtx, toolCtx } = makeTestCtx({ secrets: { "telegram.botToken": "1:x" } });
    const tg = commsConnectors.find((c) => c.id === "telegram")!;
    const send = tg.tools(connectorCtx).find((t) => t.name === "telegram_send_message")!;
    const r = await send.run(toolCtx, { text: "hi" });
    expect(r.isError).toBe(true);
    expect(resultText(r)).toMatch(/No Telegram chat is paired/);
    addToAllowlist(connectorCtx, "telegram", "42");
    const r2 = await send.run(toolCtx, { text: "hi", chatId: "43" });
    expect(resultText(r2)).toMatch(/not on the Telegram allowlist/);
    expect((await tg.status(connectorCtx)).detail).toContain("1 paired chat");
  });
  test("slack search without a user token explains the scope; smtp config validation", async () => {
    const { connectorCtx, toolCtx } = makeTestCtx({ secrets: { "slack.botToken": "xoxb" } });
    const slack = commsConnectors.find((c) => c.id === "slack")!;
    const r = await slack.tools(connectorCtx).find((t) => t.name === "slack_search_messages")!.run(toolCtx, { query: "x" });
    expect(r.isError).toBe(true);
    expect(resultText(r)).toContain("slack.userToken");
    const bad = makeTestCtx({ settings: { "smtp.host": "h", "smtp.port": "abc", "smtp.from": "a@b.c" }, secrets: { "smtp.user": "u", "smtp.pass": "p" } }).connectorCtx;
    expect(() => readSmtpConfig(bad)).toThrow(/smtp\.port must be a port number/);
    const email = commsConnectors.find((c) => c.id === "email_smtp")!;
    expect((await email.status(bad)).state).toBe("needs_setup");
    const good = makeTestCtx({ settings: { "smtp.host": "smtp.gmail.com", "smtp.port": 587, "smtp.from": "JARVIS <a@b.c>" }, secrets: { "smtp.user": "u", "smtp.pass": "p" } }).connectorCtx;
    expect(readSmtpConfig(good)).toEqual({ host: "smtp.gmail.com", port: 587, user: "u", pass: "p", from: "JARVIS <a@b.c>", security: "auto" });
    expect((await email.status(good)).detail).toContain("STARTTLS");
    const sendTool = email.tools(good).find((t) => t.name === "send_email")!;
    const bad2 = await sendTool.run({ ...makeTestCtx().toolCtx, ...good } as never, { to: ["not-an-email"], subject: "s", text: "t" });
    expect(bad2.isError).toBe(true);
    expect(resultText(bad2)).toMatch(/not a valid email/);
  });
});

describe("pure helpers", () => {
  test("phone normalisation", () => {
    expect(normalizePhone("(555) 123-4567")).toBe("+15551234567");
    expect(normalizePhone("15551234567")).toBe("+15551234567");
    expect(normalizePhone("+44 20 7946 0958")).toBe("+442079460958");
    expect(normalizePhone("0044 20 7946 0958")).toBe("+442079460958");
    expect(normalizePhone("whatsapp:+1 555 123 4567")).toBe("whatsapp:+15551234567");
    expect(() => normalizePhone("call me")).toThrow(/E\.164/);
    expect(whatsappFrom(makeTestCtx().connectorCtx)).toBe(TWILIO_SANDBOX_WA);
    expect(whatsappFrom(makeTestCtx({ settings: { "twilio.whatsappFrom": "+1 555 000 1111" } }).connectorCtx)).toBe("whatsapp:+15550001111");
  });
  test("discord targets and slack errors", () => {
    expect(parseDiscordTarget("channel:123456")).toEqual({ kind: "channel", id: "123456" });
    expect(parseDiscordTarget("user:99999")).toEqual({ kind: "user", id: "99999" });
    expect(parseDiscordTarget("dm:99999")).toEqual({ kind: "user", id: "99999" });
    expect(parseDiscordTarget("123456789")).toEqual({ kind: "channel", id: "123456789" });
    expect(() => parseDiscordTarget("#general")).toThrow();
    expect(explainSlackError("not_in_channel")).toMatch(/invite the bot/);
    expect(explainSlackError("weird")).toBe("weird");
  });
});
