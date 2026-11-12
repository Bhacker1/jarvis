import { describe, expect, test } from "bun:test";
import type { InboundMessage } from "@jarvis/core";
import { makeTestCtx } from "../../_util/sys-test-ctx";
import { rowToInbound, buildInboundSql, chatDbAccess } from "../../_util/comms-chatdb";
import { createChannels } from "..";
import { normalizeTelegramMessage, TelegramChannel } from "../telegram";
import { normalizeDiscordMessage, DiscordChannel } from "../discord";
import { normalizeSlackEvent, parseSlackThreadKey } from "../slack";
import { buildIMessageSendScript, normalizeHandle, IMessageChannel } from "../imessage";
import { buildNotificationScript, notificationParts, speakableText, MacosNotifyChannel } from "../macos-notify";
import { SmsChannel } from "../sms";
import { addToAllowlist } from "../pairing";

describe("createChannels contract", () => {
  test("six channels with the spec ids, capabilities and non-throwing status/start/stop", async () => {
    const chans = createChannels();
    expect(chans.map((c) => c.id)).toEqual(["telegram", "discord", "slack", "imessage", "sms", "macos-notify"]);
    const { connectorCtx, logs } = makeTestCtx();
    for (const c of chans) {
      const s = await c.status(connectorCtx);
      expect(["ready", "needs_setup", "unavailable", "error"]).toContain(s.state);
      expect((s.detail ?? "").length).toBeGreaterThan(10);
      expect(typeof c.capabilities.maxLength).toBe("number");
      // start() without credentials must not throw and must not start network clients.
      await c.start(connectorCtx, () => {});
      await c.stop();
    }
    const byId = Object.fromEntries(chans.map((c) => [c.id, c]));
    expect(byId.telegram!.capabilities).toEqual({ markdown: "none", maxLength: 4000, images: true, inbound: true });
    expect(byId.discord!.capabilities.maxLength).toBe(2000);
    expect(byId.slack!.capabilities.markdown).toBe("light");
    expect(byId.sms!.capabilities.inbound).toBe(false);
    expect(byId["macos-notify"]!.capabilities.inbound).toBe(false);
    expect(byId.imessage!.capabilities.markdown).toBe("none");
    expect(logs.some((l) => l.level === "warn" && /telegram channel: no bot token/.test(l.msg))).toBe(true);
  });

  test("status explains what is missing per channel", async () => {
    const { connectorCtx } = makeTestCtx();
    const chans = Object.fromEntries(createChannels().map((c) => [c.id, c]));
    const tg = await chans.telegram!.status(connectorCtx);
    expect(tg).toMatchObject({ state: "needs_setup", missing: ["telegram.botToken"] });
    const sl = await chans.slack!.status(connectorCtx);
    expect(sl.missing).toEqual(["slack.botToken", "slack.appToken"]);
    const sms = await chans.sms!.status(connectorCtx);
    expect(sms.state).toBe("needs_setup");
    expect(sms.missing).toContain("twilio.accountSid");
    const im = await chans.imessage!.status(connectorCtx);
    expect(im.detail).toMatch(/Full Disk Access/);
    const access = chatDbAccess();
    if (access.ok) expect(im.state).toBe("ready");
    else expect(im.detail).toMatch(/unavailable|NOT granted/);
    const ready = makeTestCtx({ secrets: { "telegram.botToken": "123:abc" } }).connectorCtx;
    expect((await chans.telegram!.status(ready)).state).toBe("ready");
  });

  test("send before start / without pairing fails with a clear error", async () => {
    const tg = new TelegramChannel();
    await expect(tg.send(undefined, { text: "hi" })).rejects.toThrow(/not been started/);
    const { connectorCtx } = makeTestCtx({ secrets: { "telegram.botToken": "123:abc" } });
    tg.attach(connectorCtx);
    await expect(tg.send(undefined, { text: "hi" })).rejects.toThrow(/No telegram recipient is paired/);
    await expect(tg.send("999", { text: "hi" })).rejects.toThrow(/not on the allowlist/);
    const sms = new SmsChannel();
    sms.attach(makeTestCtx().connectorCtx);
    await expect(sms.send("+15551234567", { text: "x" })).rejects.toThrow(/twilio\.accountSid/);
  });
});

describe("telegram inbound normalisation", () => {
  const base = { message_id: 7, date: 1_700_000_000, chat: { id: 4242, type: "private", first_name: "Tony" }, from: { id: 4242, first_name: "Tony", last_name: "Stark", username: "ironman" } };
  test("text message", () => {
    const m = normalizeTelegramMessage({ ...base, text: "Status report, JARVIS" });
    expect(m).toEqual({
      channel: "telegram",
      senderId: "4242",
      senderName: "Tony Stark",
      text: "Status report, JARVIS",
      attachments: undefined,
      threadKey: "4242",
      raw: { messageId: 7, fromId: "4242", chatType: "private", date: 1_700_000_000 },
    });
  });
  test("photo with caption, document, group chat naming, replies", () => {
    const photo = normalizeTelegramMessage({ ...base, caption: "look", photo: [{ file_id: "small" }, { file_id: "big" }] })!;
    expect(photo.text).toBe("look");
    expect(photo.attachments).toEqual([{ name: "photo:big", mediaType: "image/jpeg" }]);
    const doc = normalizeTelegramMessage({ ...base, document: { file_id: "d", file_name: "report.pdf", mime_type: "application/pdf" } })!;
    expect(doc.text).toBe("[report.pdf]");
    expect(doc.attachments![0]!.mediaType).toBe("application/pdf");
    const group = normalizeTelegramMessage({ ...base, chat: { id: -100123, type: "supergroup", title: "Avengers" }, text: "hi" })!;
    expect(group.senderId).toBe("-100123");
    expect(group.senderName).toBe("Tony Stark in Avengers");
    const reply = normalizeTelegramMessage({ ...base, text: "yes", reply_to_message: { message_id: 1, text: "Shall I?" } })!;
    expect(reply.text).toBe('(replying to: "Shall I?")\nyes');
  });
  test("voice notes normalise to a '[voice]' placeholder + audio attachment (transcription happens in enrichTelegramVoice)", () => {
    const voice = normalizeTelegramMessage({ ...base, voice: { file_id: "v1", duration: 3 } })!;
    expect(voice.text).toBe("[voice]");
    expect(voice.attachments).toEqual([{ name: "voice:v1", mediaType: "audio/ogg" }]);
  });
  test("bots, empty and service messages are dropped; location/contact are rendered", () => {
    expect(normalizeTelegramMessage({ ...base, from: { ...base.from, is_bot: true }, text: "x" })).toBeNull();
    expect(normalizeTelegramMessage({ ...base })).toBeNull();
    expect(normalizeTelegramMessage({ ...base, location: { latitude: 1.5, longitude: 2.5 } })!.text).toBe("[location 1.5, 2.5]");
    expect(normalizeTelegramMessage({ ...base, contact: { phone_number: "+1555", first_name: "Pepper" } })!.text).toBe("[contact Pepper +1555]");
  });
});

describe("discord inbound normalisation", () => {
  const author = { id: "111", username: "tony", globalName: "Tony Stark" };
  test("DM → user: sender; guild → channel: sender; bot mention stripped", () => {
    const dm = normalizeDiscordMessage({ id: "m1", content: "hello", channelId: "dm1", guildId: null, author }, "BOT")!;
    expect(dm.senderId).toBe("user:111");
    expect(dm.senderName).toBe("Tony Stark");
    expect(dm.threadKey).toBe("channel:dm1");
    const guild = normalizeDiscordMessage({ id: "m2", content: "<@BOT> deploy it <@!BOT>", channelId: "c9", guildId: "g1", author, attachments: [{ name: "a.png", contentType: "image/png", url: "https://cdn/a.png" }] }, "BOT")!;
    expect(guild.senderId).toBe("channel:c9");
    expect(guild.text).toBe("deploy it");
    expect(guild.attachments).toEqual([{ name: "a.png", mediaType: "image/png", url: "https://cdn/a.png" }]);
  });
  test("bots and empty messages are dropped; attachment-only gets a placeholder", () => {
    expect(normalizeDiscordMessage({ id: "x", content: "hi", channelId: "c", guildId: null, author: { ...author, bot: true } })).toBeNull();
    expect(normalizeDiscordMessage({ id: "x", content: "   ", channelId: "c", guildId: null, author })).toBeNull();
    expect(normalizeDiscordMessage({ id: "x", content: "", channelId: "c", guildId: null, author, attachments: [{ name: null, contentType: null, url: "u" }] })!.text).toBe("[attachment]");
  });
});

describe("slack inbound normalisation", () => {
  test("DMs and mentions pass; channel chatter, bots, edits and self messages are dropped", () => {
    const dm = normalizeSlackEvent({ type: "message", user: "U1", text: "hey <@UBOT> check <https://x.y|this> &amp; that", channel: "D1", channel_type: "im", ts: "1.1" }, "UBOT")!;
    expect(dm).toMatchObject({ senderId: "U1", text: "hey check this (https://x.y) & that", threadKey: "D1" });
    const mention = normalizeSlackEvent({ type: "app_mention", user: "U2", text: "<@UBOT> status", channel: "C1", ts: "5.5", thread_ts: "4.4" }, "UBOT")!;
    expect(mention.text).toBe("status");
    expect(mention.threadKey).toBe("C1|4.4");
    const mentionNoThread = normalizeSlackEvent({ type: "app_mention", user: "U2", text: "<@UBOT> status", channel: "C1", ts: "5.5" }, "UBOT")!;
    expect(mentionNoThread.threadKey).toBe("C1|5.5");
    expect(normalizeSlackEvent({ type: "message", user: "U1", text: "x", channel: "C1", channel_type: "channel", ts: "1" }, "UBOT")).toBeNull();
    expect(normalizeSlackEvent({ type: "message", bot_id: "B1", text: "x", channel: "D1", channel_type: "im", ts: "1" })).toBeNull();
    expect(normalizeSlackEvent({ type: "message", user: "U1", subtype: "message_changed", text: "x", channel: "D1", channel_type: "im", ts: "1" })).toBeNull();
    expect(normalizeSlackEvent({ type: "message", user: "UBOT", text: "x", channel: "D1", channel_type: "im", ts: "1" }, "UBOT")).toBeNull();
    expect(parseSlackThreadKey("C1|4.4")).toEqual({ channel: "C1", threadTs: "4.4" });
    expect(parseSlackThreadKey("U9")).toEqual({ channel: "U9", threadTs: undefined });
  });
});

describe("imessage", () => {
  test("chat.db row → InboundMessage (text, attributedBody fallback, attachments, groups)", () => {
    const plain = rowToInbound({ rowid: 10, date: 780_000_000_000_000_000, is_from_me: 0, handle: "+15551234567", chat_name: "", chat_identifier: "+15551234567", text: "Good morning", body_hex: null, has_attachments: 0, service: "iMessage" })!;
    expect(plain).toMatchObject({ channel: "imessage", senderId: "+15551234567", text: "Good morning", threadKey: "+15551234567", attachments: undefined });
    expect((plain.raw as { rowid: number; at: string; isGroup: boolean }).rowid).toBe(10);
    expect((plain.raw as { at: string }).at).toBe("2025-09-19T18:40:00.000Z");
    // attributedBody: … "NSString" 01 94 84 01 2B <len> <utf8>
    const body = Buffer.concat([Buffer.from("streamtyped\u0000NSString", "latin1"), Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b, 0x05]), Buffer.from("Hello"), Buffer.from([0x86])]);
    const attributed = rowToInbound({ rowid: 11, date: 0, is_from_me: 0, handle: "tony@stark.com", chat_name: "Tony", chat_identifier: "tony@stark.com", text: null, body_hex: body.toString("hex"), has_attachments: 0, service: "iMessage" })!;
    expect(attributed.text).toBe("Hello");
    expect(attributed.senderName).toBe("Tony");
    const att = rowToInbound({ rowid: 12, date: 0, is_from_me: 0, handle: "+1555", chat_name: "", chat_identifier: "+1555", text: null, body_hex: null, has_attachments: 1, service: "SMS" })!;
    expect(att.text).toBe("[attachment]");
    expect(att.attachments!.length).toBe(1);
    expect(rowToInbound({ rowid: 13, date: 0, is_from_me: 0, handle: "+1555", chat_name: "", chat_identifier: "", text: null, body_hex: null, has_attachments: 0, service: "SMS" })).toBeNull();
    // Group-ness comes from chat.style = 43, not the "chat…" identifier prefix.
    const group = rowToInbound({ rowid: 14, date: 0, is_from_me: 0, handle: "5550001234", chat_name: "Fam", chat_identifier: "chat123456", chat_guid: "iMessage;+;chat123456", chat_style: 43, text: "hi all", body_hex: null, has_attachments: 0, service: "iMessage" })!;
    expect(group.raw).toMatchObject({ isGroup: true, chatGuid: "iMessage;+;chat123456", handleNorm: "+15550001234", groupName: "Fam", isFromMe: false });
    expect(group.threadKey).toBe("iMessage;+;chat123456");
    expect(group.senderId).toBe("+15550001234");
    expect(group.senderName).toBeUndefined(); // the group's name is not the person's name
    const prefixOnly = rowToInbound({ rowid: 15, date: 0, is_from_me: 0, handle: "+1555", chat_name: "", chat_identifier: "chat999", chat_style: 45, text: "x", body_hex: null, has_attachments: 0, service: "iMessage" })!;
    expect((prefixOnly.raw as { isGroup: boolean }).isGroup).toBe(false);
  });
  test("inbound SQL reads every row after a ROWID, oldest first (classification happens in JS)", () => {
    const sql = buildInboundSql(500, 20);
    expect(sql).toContain("m.ROWID > 500");
    expect(sql).toContain("c.style");
    expect(sql).toContain("c.guid");
    expect(sql).toContain("ORDER BY m.ROWID ASC");
    expect(sql).toContain("LIMIT 20");
    expect(buildInboundSql(-5, 9999)).toContain("m.ROWID > 0");
    expect(buildInboundSql(-5, 9999)).toContain("LIMIT 500");
  });
  test("send script escapes text; handles are normalised", () => {
    const s = buildIMessageSendScript("+15551234567", 'He said "hi" \\ bye');
    expect(s).toContain('send "He said \\"hi\\" \\\\ bye" to theBuddy');
    expect(s).toContain('participant "+15551234567"');
    expect(s).toContain("service type = iMessage");
    expect(buildIMessageSendScript("+15551234567", "x", "sms")).toContain("service type = SMS");
    expect(buildIMessageSendScript("", "x", "imessage", "iMessage;+;chat1")).toContain('chat id "iMessage;+;chat1"');
    expect(normalizeHandle("(555) 123-4567")).toBe("+15551234567");
    expect(normalizeHandle("+44 20 7946 0958")).toBe("+442079460958");
    expect(normalizeHandle("Tony@Stark.com")).toBe("tony@stark.com");
    expect(() => normalizeHandle("nope")).toThrow();
  });
  test("poll on a fixture chat.db copy delivers only allowlisted senders and issues codes otherwise", async () => {
    const { Database } = await import("bun:sqlite");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "jarvis-imsg-test-"));
    const dbPath = join(dir, "chat.db");
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
      CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, chat_identifier TEXT, display_name TEXT);
      CREATE TABLE message (ROWID INTEGER PRIMARY KEY, date INTEGER, is_from_me INTEGER, handle_id INTEGER, text TEXT, attributedBody BLOB, cache_has_attachments INTEGER DEFAULT 0, service TEXT, item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0);
      CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
      INSERT INTO handle VALUES (1, '+15550001'), (2, '+15550002');
      INSERT INTO chat VALUES (1, '+15550001', ''), (2, '+15550002', '');
      INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service) VALUES (1, 1, 0, 1, 'old message', 'iMessage');
      INSERT INTO chat_message_join VALUES (1, 1);`);
    db.close();
    const { connectorCtx, settings, logs } = makeTestCtx();
    addToAllowlist(connectorCtx, "imessage", "+15550001");
    const sent: { handle: string; text: string }[] = [];
    const ch = new IMessageChannel({ dbPath, send: async (handle, text) => {
      sent.push({ handle, text });
      return { ok: true, service: "imessage", status: "delivered", target: handle };
    } });
    const got: InboundMessage[] = [];
    // Mimic start()'s high-water mark without the macOS/FDA gate.
    settings.set("channels.imessage.lastRowId", 1);
    ch.attach(connectorCtx);
    (ch as unknown as { onInbound: (m: InboundMessage) => void }).onInbound = (m) => got.push(m);
    expect(await ch.poll()).toEqual([]); // nothing new
    const db2 = new Database(dbPath);
    db2.exec(`INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service) VALUES (2, 2, 0, 1, 'paired sender', 'iMessage'), (3, 3, 1, 1, 'from me', 'iMessage'), (4, 4, 0, 2, 'stranger', 'SMS');
      INSERT INTO chat_message_join VALUES (1, 2), (1, 3), (2, 4);`);
    db2.close();
    writeFileSync(join(dir, "touch"), "x"); // ensure mtime moves on fast filesystems
    const delivered = await ch.poll();
    expect(delivered.map((m) => m.text)).toEqual(["paired sender"]);
    expect(got.length).toBe(1);
    expect(settings.get("channels.imessage.lastRowId")).toBe(4);
    // The stranger got a pairing request recorded for the owner to confirm in the UI —
    // and was NOT texted back (real people must never receive pairing codes).
    const pending = settings.get("channels.imessage.pending") as Record<string, { code: string }>;
    expect(Object.keys(pending)).toEqual(["+15550002"]);
    expect(pending["+15550002"]!.code).toMatch(/^\d{6}$/);
    expect(sent).toEqual([]);
    expect(logs.some((l) => l.level === "error")).toBe(false);
    // Allowlisting the stranger makes the next message flow through.
    addToAllowlist(connectorCtx, "imessage", "+15550002");
    const db3 = new Database(dbPath);
    db3.exec("INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service) VALUES (5, 5, 0, 2, 'now paired', 'SMS'); INSERT INTO chat_message_join VALUES (2, 5);");
    db3.close();
    expect((await ch.poll()).map((m) => m.text)).toEqual(["now paired"]);
  });
});

describe("macos-notify", () => {
  test("notification parts + script escaping + speakable text", () => {
    const p = notificationParts("**Build finished** — see https://example.com/x\nsecond line", "high");
    expect(p.title).toBe("JARVIS — attention");
    expect(p.body).toBe("Build finished — see https://example.com/x second line");
    expect(notificationParts("x".repeat(500)).body.length).toBe(240);
    expect(buildNotificationScript({ title: 'J "A"', body: "b\\c", sound: "Glass" })).toBe('display notification "b\\\\c" with title "J \\"A\\"" sound name "Glass"');
    expect(speakableText("Done: **ok** https://a.b/c")).toBe("Done: ok a link");
    expect(speakableText("w ".repeat(400)).length).toBeLessThanOrEqual(602);
  });
  test("status reflects voice settings", async () => {
    const ch = new MacosNotifyChannel();
    const s = await ch.status(makeTestCtx({ settings: { "voice.enabled": true, "voice.voice": "Daniel" } }).connectorCtx);
    if (process.platform === "darwin") expect(s.detail).toContain("voice on (Daniel)");
    else expect(s.state).toBe("unavailable");
  });
});

describe("discord channel send guard", () => {
  test("rejects unpaired targets without touching the network", async () => {
    const ch = new DiscordChannel();
    ch.attach(makeTestCtx({ secrets: { "discord.botToken": "t" } }).connectorCtx);
    await expect(ch.send("channel:1", { text: "x" })).rejects.toThrow(/allowlist/);
  });
});
