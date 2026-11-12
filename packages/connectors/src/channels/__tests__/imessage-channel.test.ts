import { describe, expect, test } from "bun:test";
import type { InboundMessage } from "@jarvis/core";
import { makeTestCtx } from "../../_util/sys-test-ctx";
import { makeChatDb, STYLE_DIRECT, STYLE_GROUP } from "../../_util/__tests__/_chatdb-fixture";
import { IMessageChannel, memorySeenStore, type IMessageSendFn } from "../imessage";
import { addToAllowlist, isAllowed, requestPairing, revokePairing } from "../pairing";
import type { IMessageRaw } from "../../_util/comms-chatdb";

function fixture() {
  const fx = makeChatDb();
  fx.exec(`INSERT INTO handle VALUES (1, '+15550001234', 'iMessage'), (2, '+15550005678', 'iMessage'), (3, '262966', 'SMS');
    INSERT INTO chat VALUES (1, 'iMessage;-;+15550001234', ${STYLE_DIRECT}, '+15550001234', '', 'iMessage'),
                            (2, 'iMessage;-;+15550005678', ${STYLE_DIRECT}, '+15550005678', '', 'iMessage'),
                            (3, 'iMessage;+;chat77', ${STYLE_GROUP}, 'chat77', 'Weekend Crew', 'iMessage'),
                            (4, 'SMS;-;262966', ${STYLE_DIRECT}, '262966', '', 'SMS');
    INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service) VALUES (1, 1, 0, 1, 'old', 'iMessage');
    INSERT INTO chat_message_join VALUES (1, 1);`);
  return fx;
}

function setup(opts: { hook?: (m: InboundMessage & { raw: IMessageRaw }) => void | Promise<void>; seen?: ReturnType<typeof memorySeenStore> } = {}) {
  const fx = fixture();
  const t = makeTestCtx();
  const sent: { target: string; text: string; chatGuid?: string }[] = [];
  const send: IMessageSendFn = async (target, text, o) => {
    sent.push({ target, text, chatGuid: o.chatGuid });
    return { ok: true, service: "imessage", status: "delivered", target };
  };
  const got: InboundMessage[] = [];
  const mk = () => {
    const ch = new IMessageChannel({ dbPath: fx.path, send, onRawInbound: opts.hook, seen: opts.seen });
    ch.attach(t.connectorCtx);
    (ch as unknown as { onInbound: (m: InboundMessage) => void }).onInbound = (m) => got.push(m);
    return ch;
  };
  t.settings.set("channels.imessage.lastRowId", 1);
  return { fx, ...t, sent, got, mk, ch: mk() };
}

describe("imessage channel: handles, groups and replies", () => {
  test("allowlist compares normalised handles (5550001234 ≡ +15550001234)", () => {
    const { connectorCtx, settings } = makeTestCtx();
    addToAllowlist(connectorCtx, "imessage", "(555) 000-1234");
    expect(settings.get("channels.imessage.allowlist")).toEqual(["+15550001234"]);
    expect(isAllowed(connectorCtx, "imessage", "+15550001234")).toBe(true);
    expect(isAllowed(connectorCtx, "imessage", "5550001234")).toBe(true);
    addToAllowlist(connectorCtx, "imessage", "+1 555 000 1234");
    expect(settings.get("channels.imessage.allowlist")).toEqual(["+15550001234"]); // no duplicate
    requestPairing(connectorCtx, "imessage", "5550009999");
    expect(Object.keys(settings.get("channels.imessage.pending") as object)).toEqual(["+15550009999"]);
    expect(revokePairing(connectorCtx, "imessage", "5550001234")).toBe(true);
    expect(isAllowed(connectorCtx, "imessage", "+15550001234")).toBe(false);
    // Non-handle channels keep exact comparison.
    addToAllowlist(connectorCtx, "telegram", "4242");
    expect(isAllowed(connectorCtx, "telegram", "04242")).toBe(false);
  });

  test("a reply to a GROUP message goes to the chat GUID, never the sender's 1:1 thread", async () => {
    const s = setup();
    addToAllowlist(s.connectorCtx, "imessage", "+15550001234");
    s.fx.exec("INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service) VALUES (2, 2, 0, 1, 'who is in for saturday', 'iMessage'); INSERT INTO chat_message_join VALUES (3, 2);");
    const [m] = await s.ch.poll();
    expect(m!.raw).toMatchObject({ isGroup: true, chatGuid: "iMessage;+;chat77", groupName: "Weekend Crew" });
    expect(m!.senderName).not.toBe("Weekend Crew");
    await s.ch.send(undefined, { text: "count me in", replyTo: m });
    await s.ch.send(m!.senderId, { text: "explicit sender id", replyTo: m });
    await s.ch.send("5550001234", { text: "unnormalised sender id", replyTo: m });
    expect(s.sent.map((x) => x.chatGuid)).toEqual(["iMessage;+;chat77", "iMessage;+;chat77", "iMessage;+;chat77"]);
    expect(s.sent.every((x) => x.target === "iMessage;+;chat77")).toBe(true);
    // Without a GUID we refuse rather than fall back to the 1:1 thread.
    const noGuid = { ...m!, raw: { ...(m!.raw as IMessageRaw), chatGuid: "" } };
    await expect(s.ch.send(undefined, { text: "x", replyTo: noGuid })).rejects.toThrow(/chat GUID is unknown/);
  });

  test("1:1 replies go to the normalised handle; senderName comes from pairing names", async () => {
    const s = setup();
    addToAllowlist(s.connectorCtx, "imessage", "5550005678", "Pepper");
    s.fx.exec("INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service) VALUES (2, 2, 0, 2, 'dinner?', 'iMessage'); INSERT INTO chat_message_join VALUES (2, 2);");
    const [m] = await s.ch.poll();
    expect(m!.senderName).toBe("Pepper");
    expect(m!.raw).toMatchObject({ isGroup: false, handleNorm: "+15550005678", chatGuid: "iMessage;-;+15550005678", isFromMe: false, service: "iMessage" });
    await s.ch.send(undefined, { text: "yes", replyTo: m });
    expect(s.sent).toEqual([{ target: "+15550005678", text: "yes", chatGuid: undefined }]);
    await expect(s.ch.send("+15550009999", { text: "x" })).rejects.toThrow(/allowlist/);
  });
});

describe("imessage channel: polling, raw hook, high-water mark", () => {
  test("raw hook sees every real message (unknown, group, short code, from-me) before allowlist filtering; tapbacks/unsends never", async () => {
    const raws: (InboundMessage & { raw: IMessageRaw })[] = [];
    const s = setup({ hook: (m) => void raws.push(m) });
    addToAllowlist(s.connectorCtx, "imessage", "+15550001234");
    s.fx.exec(`INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service, associated_message_type, date_retracted, item_type) VALUES
      (2, 2, 0, 2, 'stranger', 'iMessage', 0, 0, 0),
      (3, 3, 0, 1, 'Liked "x"', 'iMessage', 2001, 0, 0),
      (4, 4, 0, 1, 'paired', 'iMessage', 0, 0, 0),
      (5, 5, 1, 1, 'my own reply', 'iMessage', 0, 0, 0),
      (6, 6, 0, 3, 'Your code is 123456', 'SMS', 0, 0, 0),
      (7, 7, 0, 1, NULL, 'iMessage', 0, 99, 0),
      (8, 8, 0, 2, 'group hi', 'iMessage', 0, 0, 0),
      (9, 9, 0, 0, 'renamed the group', 'iMessage', 0, 0, 2);
      INSERT INTO chat_message_join VALUES (2,2),(1,3),(1,4),(1,5),(4,6),(1,7),(3,8),(3,9);`);
    const delivered = await s.ch.poll();
    expect(delivered.map((m) => m.text)).toEqual(["paired"]);
    expect(raws.map((m) => m.text)).toEqual(["stranger", "paired", "my own reply", "Your code is 123456", "group hi"]);
    expect(raws.find((m) => m.text === "my own reply")!.raw.isFromMe).toBe(true);
    expect(raws.find((m) => m.text === "Your code is 123456")!.raw.handleNorm).toBe("262966");
    expect(s.settings.get("channels.imessage.lastRowId")).toBe(9);
    // Non-allowlisted senders are the ProxyResponder's (raw hook): no pairing request,
    // no code, no event — pairing an iMessage handle is an explicit owner action only.
    expect(s.settings.get("channels.imessage.pending") ?? {}).toEqual({});
    expect(s.events.filter((e) => e.type === "channel.pairing_requested")).toEqual([]);
    expect(s.sent).toEqual([]);
  });

  test("the mark is persisted only after a row is handled: a failing hook holds the mark and the row is retried, not lost", async () => {
    let fail = true;
    const raws: number[] = [];
    const s = setup({
      hook: (m) => {
        if (m.raw.rowid === 3 && fail) throw new Error("db locked");
        raws.push(m.raw.rowid);
      },
    });
    addToAllowlist(s.connectorCtx, "imessage", "+15550001234");
    s.fx.exec(`INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service) VALUES (2, 2, 0, 1, 'a', 'iMessage'), (3, 3, 0, 1, 'b', 'iMessage'), (4, 4, 0, 1, 'c', 'iMessage');
      INSERT INTO chat_message_join VALUES (1,2),(1,3),(1,4);`);
    expect((await s.ch.poll()).map((m) => m.text)).toEqual(["a"]);
    expect(s.settings.get("channels.imessage.lastRowId")).toBe(2); // stopped before the failed row
    fail = false;
    expect((await s.ch.poll()).map((m) => m.text)).toEqual(["b", "c"]); // retried although chat.db did not change
    expect(raws).toEqual([2, 3, 4]);
    expect(s.settings.get("channels.imessage.lastRowId")).toBe(4);
    expect(s.got.map((m) => m.text)).toEqual(["a", "b", "c"]); // nothing doubled
  });

  test("a row whose hook keeps failing is given up after IMESSAGE_HOOK_MAX_ATTEMPTS (no stall) and still dispatched", async () => {
    const s = setup({ hook: () => { throw new Error("always"); } });
    addToAllowlist(s.connectorCtx, "imessage", "+15550001234");
    s.fx.exec("INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service) VALUES (2, 2, 0, 1, 'stuck', 'iMessage'); INSERT INTO chat_message_join VALUES (1,2);");
    expect(await s.ch.poll()).toEqual([]);
    expect(await s.ch.poll()).toEqual([]);
    expect((await s.ch.poll()).map((m) => m.text)).toEqual(["stuck"]);
    expect(s.settings.get("channels.imessage.lastRowId")).toBe(2);
  });

  test("dedupe by ROWID: a restart with a stale mark does not re-deliver handled rows", async () => {
    const seen = memorySeenStore();
    const s = setup({ seen });
    addToAllowlist(s.connectorCtx, "imessage", "+15550001234");
    s.fx.exec("INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service) VALUES (2, 2, 0, 1, 'once', 'iMessage'); INSERT INTO chat_message_join VALUES (1,2);");
    expect((await s.ch.poll()).length).toBe(1);
    // Simulate a crash after dispatch but before the mark was saved.
    s.settings.set("channels.imessage.lastRowId", 1);
    const restarted = s.mk();
    expect(await restarted.poll()).toEqual([]);
    expect(s.got.length).toBe(1);
    expect(s.settings.get("channels.imessage.lastRowId")).toBe(2); // mark caught up
  });
});

describe("imessage channel: no pairing from inbound texts", () => {
  test("a constant texter who is not allowlisted never raises a pairing request; the raw hook still sees every text", async () => {
    const raws: string[] = [];
    const s = setup({ hook: (m) => void raws.push(m.text) });
    // Many ordinary texts from someone the owner never paired (e.g. a partner who texts all day).
    s.fx.exec(`INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service) VALUES
      (2, 2, 0, 2, 'Oh I just got out of shower', 'iMessage'),
      (3, 3, 0, 2, 'I fell asleep before you I think', 'iMessage'),
      (4, 4, 0, 2, 'No we didn’t', 'iMessage');
      INSERT INTO chat_message_join VALUES (2,2),(2,3),(2,4);`);
    const delivered = await s.ch.poll();
    expect(delivered).toEqual([]); // never reaches the agent
    expect(raws).toEqual(["Oh I just got out of shower", "I fell asleep before you I think", "No we didn’t"]);
    expect(s.settings.get("channels.imessage.pending") ?? {}).toEqual({});
    expect(s.events).toEqual([]);
    expect(s.sent).toEqual([]);
  });

  test("an owner-allowlisted handle (explicit owner action) is still dispatched", async () => {
    const s = setup();
    addToAllowlist(s.connectorCtx, "imessage", "+15550005678");
    s.fx.exec(`INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service) VALUES (2, 2, 0, 2, 'status?', 'iMessage');
      INSERT INTO chat_message_join VALUES (2,2);`);
    const delivered = await s.ch.poll();
    expect(delivered.map((m) => m.text)).toEqual(["status?"]);
    expect(s.events).toEqual([]);
  });
});
