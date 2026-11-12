import { describe, expect, test } from "bun:test";
import { handleKey, handleKind, isChatGuid, isShortCode, normalizeHandle, sameHandle, tryNormalizeHandle } from "../imessage-handle";
import { confirmSent, MESSAGES_RUNNING_SCRIPT, sendIMessage, type OsaRunner } from "../imessage-send";
import { readThread } from "../imessage-thread";
import { buildRecentMessagesSql } from "../sys-messages-db";
import { inboundKind } from "../comms-chatdb";
import { directReader, makeChatDb, STYLE_DIRECT, STYLE_GROUP } from "./_chatdb-fixture";

describe("imessage handle normalisation", () => {
  const table: [string, string][] = [
    ["5551234567", "+15551234567"],
    ["+15551234567", "+15551234567"],
    ["(555) 123-4567", "+15551234567"],
    ["555.123.4567", "+15551234567"],
    ["1 555 123 4567", "+15551234567"],
    ["+1 (555) 123-4567", "+15551234567"],
    ["tel:+15551234567", "+15551234567"],
    ["+44 20 7946 0958", "+442079460958"],
    ["  Tony@Stark.COM ", "tony@stark.com"],
    ["mailto:Pepper@Stark.com", "pepper@stark.com"],
  ];
  for (const [input, want] of table) test(`${JSON.stringify(input)} → ${want}`, () => expect(normalizeHandle(input)).toBe(want));
  test("invalid handles throw / return null", () => {
    expect(() => normalizeHandle("Mom")).toThrow();
    expect(() => normalizeHandle("a@b")).toThrow();
    expect(tryNormalizeHandle("nope")).toBeNull();
    expect(tryNormalizeHandle(undefined)).toBeNull();
  });
  test("5551234567 and +15551234567 are the same person", () => {
    expect(sameHandle("5551234567", "+15551234567")).toBe(true);
    expect(sameHandle("(555) 123-4567", "+1 555 123 4567")).toBe(true);
    expect(sameHandle("TONY@stark.com", "tony@stark.com")).toBe(true);
    expect(sameHandle("+15551234567", "+15551234568")).toBe(false);
    expect(sameHandle("", "")).toBe(false);
  });
  test("short codes (3–6 digits) are recognised and keyed as bare digits", () => {
    for (const s of ["262966", "72975", "889", "22-000"]) expect(isShortCode(s)).toBe(true);
    for (const s of ["12", "1234567", "+262966", "5551234567", "a@b.co"]) expect(isShortCode(s)).toBe(false);
    expect(handleKey("262 966")).toBe("262966");
    expect(handleKind("262966")).toBe("shortcode");
    expect(handleKind("5551234567")).toBe("phone");
    expect(handleKind("a@b.co")).toBe("email");
    expect(handleKind("Mom")).toBe("other");
    expect(handleKey("Some Chat")).toBe("some chat");
  });
  test("chat GUIDs", () => {
    expect(isChatGuid("iMessage;+;chat123")).toBe(true);
    expect(isChatGuid("SMS;-;+15551234567")).toBe(true);
    expect(isChatGuid("+15551234567")).toBe(false);
  });
  test("read_recent_messages LIKE filter matches either phone spelling", () => {
    expect(buildRecentMessagesSql({ limit: 5, contact: "+15551234567" })).toContain("h.id LIKE '%5551234567%'");
    expect(buildRecentMessagesSql({ limit: 5, contact: "(555) 123-4567" })).toContain("h.id LIKE '%5551234567%'");
    expect(buildRecentMessagesSql({ limit: 5, contact: "Tony@Stark.com" })).toContain("h.id LIKE '%tony@stark.com%'");
    expect(buildRecentMessagesSql({ limit: 5, contact: "mom" })).toContain("c.display_name LIKE '%mom%'");
  });
});

/** Fake Messages.app: answers the is-running probe and "sends" by writing the from-me row a real Mac would write. */
function fakeMessages(fx: ReturnType<typeof makeChatDb>, behaviour: { running?: boolean; imessage?: "ok" | "osa_error" | "db_error" | "pending"; sms?: "ok" | "osa_error" | "db_error" }) {
  const scripts: string[] = [];
  const runner: OsaRunner = async (script) => {
    if (script === MESSAGES_RUNNING_SCRIPT) return { ok: true, output: String(behaviour.running ?? true) };
    scripts.push(script);
    const sms = /service type = SMS/.test(script);
    const groupGuid = /chat id "([^"]+)"/.exec(script)?.[1];
    const mode = sms ? behaviour.sms ?? "ok" : behaviour.imessage ?? "ok";
    if (mode === "osa_error") return { ok: false, output: "", error: "Can't get participant" };
    const text = /send "((?:[^"\\]|\\.)*)" to/.exec(script)![1]!.replace(/\\(.)/g, "$1");
    const rowid = Math.max(1000, ...(directReader(fx.path)("SELECT MAX(ROWID) AS m FROM message") as { m: number }[]).map((r) => r.m)) + 1;
    const err = mode === "db_error" ? 22 : 0;
    const delivered = mode === "ok" && !sms ? 1 : 0;
    const chatId = groupGuid ? 3 : sms ? 2 : 1;
    fx.exec(`INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service, error, is_delivered, is_sent) VALUES (${rowid}, 1, 1, ${groupGuid ? 0 : 1}, '${text.replace(/'/g, "''")}', '${sms ? "SMS" : "iMessage"}', ${err}, ${delivered}, ${mode === "ok" ? 1 : 0});
      INSERT INTO chat_message_join VALUES (${chatId}, ${rowid});`);
    return { ok: true, output: "sent" };
  };
  return { runner, scripts };
}

function sendFixture() {
  const fx = makeChatDb();
  fx.exec(`INSERT INTO handle VALUES (1, '+15551234567', 'iMessage'), (2, '+15559990000', 'iMessage');
    INSERT INTO chat VALUES (1, 'iMessage;-;+15551234567', ${STYLE_DIRECT}, '+15551234567', '', 'iMessage'),
                            (2, 'SMS;-;+15551234567', ${STYLE_DIRECT}, '+15551234567', '', 'SMS'),
                            (3, 'iMessage;+;chat42', ${STYLE_GROUP}, 'chat42', 'Avengers', 'iMessage');
    INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service) VALUES (5, 1, 0, 1, 'hello', 'iMessage');
    INSERT INTO chat_message_join VALUES (1, 5);`);
  return fx;
}

const fast = { confirmTimeoutMs: 50, pollMs: 5 };

describe("sendIMessage + confirmSent against a fixture chat.db", () => {
  test("delivered iMessage is confirmed with its chat.db ROWID", async () => {
    const fx = sendFixture();
    const m = fakeMessages(fx, {});
    const r = await sendIMessage("5551234567", "On my way", { runOsa: m.runner, readDb: directReader(fx.path), ...fast });
    expect(r).toMatchObject({ ok: true, service: "imessage", status: "delivered", chatRowId: 1001, target: "+15551234567" });
    expect(r.retriedViaSms).toBeUndefined();
    expect(m.scripts.length).toBe(1);
    expect(m.scripts[0]).toContain('participant "+15551234567"');
  });
  test("an iMessage that chat.db marks as errored is retried once over SMS (auto)", async () => {
    const fx = sendFixture();
    const m = fakeMessages(fx, { imessage: "db_error" });
    const r = await sendIMessage("+15551234567", "hi", { runOsa: m.runner, readDb: directReader(fx.path), ...fast });
    expect(r).toMatchObject({ ok: true, service: "sms", status: "sent", chatRowId: 1002, retriedViaSms: true });
    expect(m.scripts.length).toBe(2);
    expect(m.scripts[1]).toContain("service type = SMS");
  });
  test("osascript failure on iMessage also falls back to SMS; both failing reports both errors", async () => {
    const fx = sendFixture();
    const ok = await sendIMessage("+15551234567", "hi", { runOsa: fakeMessages(fx, { imessage: "osa_error" }).runner, readDb: directReader(fx.path), ...fast });
    expect(ok).toMatchObject({ ok: true, service: "sms", retriedViaSms: true });
    const bad = await sendIMessage("+15551234567", "hi", { runOsa: fakeMessages(fx, { imessage: "db_error", sms: "db_error" }).runner, readDb: directReader(fx.path), ...fast });
    expect(bad.ok).toBe(false);
    expect(bad.status).toBe("failed");
    expect(bad.error).toMatch(/iMessage: Messages reported send error 22.*SMS: Messages reported send error 22/);
  });
  test("service imessage never retries; service sms goes straight to SMS", async () => {
    const fx = sendFixture();
    const m = fakeMessages(fx, { imessage: "db_error" });
    const r = await sendIMessage("+15551234567", "hi", { service: "imessage", runOsa: m.runner, readDb: directReader(fx.path), ...fast });
    expect(r.ok).toBe(false);
    expect(m.scripts.length).toBe(1);
    const s = fakeMessages(fx, {});
    expect(await sendIMessage("+15551234567", "hi", { service: "sms", runOsa: s.runner, readDb: directReader(fx.path), ...fast })).toMatchObject({ ok: true, service: "sms", status: "sent" });
    expect(s.scripts[0]).toContain("service type = SMS");
  });
  test("group sends go to the chat GUID and are never retried over SMS", async () => {
    const fx = sendFixture();
    const m = fakeMessages(fx, {});
    const r = await sendIMessage("", "team update", { chatGuid: "iMessage;+;chat42", runOsa: m.runner, readDb: directReader(fx.path), ...fast });
    expect(r).toMatchObject({ ok: true, status: "delivered", target: "iMessage;+;chat42" });
    expect(m.scripts[0]).toContain('chat id "iMessage;+;chat42"');
    expect(m.scripts[0]).not.toContain("participant");
  });
  test("Messages.app not running → clear error, nothing sent", async () => {
    const fx = sendFixture();
    const m = fakeMessages(fx, { running: false });
    const r = await sendIMessage("+15551234567", "hi", { runOsa: m.runner, readDb: directReader(fx.path), ...fast });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Messages\.app is not running/);
    expect(m.scripts.length).toBe(0);
  });
  test("no chat.db access → sent but unconfirmed; bad input rejected before osascript", async () => {
    const fx = sendFixture();
    const m = fakeMessages(fx, {});
    expect(await sendIMessage("+15551234567", "hi", { runOsa: m.runner, readDb: null })).toMatchObject({ ok: true, status: "unconfirmed", service: "imessage" });
    const unreadable = () => {
      throw new Error("EPERM");
    };
    expect(await sendIMessage("+15551234567", "hi", { runOsa: m.runner, readDb: unreadable, ...fast })).toMatchObject({ ok: true, status: "unconfirmed" });
    expect((await sendIMessage("Mom", "hi", { runOsa: m.runner })).error).toMatch(/not a phone number/);
    expect((await sendIMessage("+15551234567", "  ", { runOsa: m.runner })).error).toMatch(/empty/);
    expect((await sendIMessage("x", "hi", { chatGuid: "nope", runOsa: m.runner })).error).toMatch(/chat GUID/);
  });
  test("confirmSent polls until the row appears; a row without delivery counts as sent at the deadline", async () => {
    const fx = sendFixture();
    let t = 0;
    let polls = 0;
    const reader = directReader(fx.path);
    const res = await confirmSent({ target: "+15551234567", text: "late", afterRowId: 5 }, (sql) => {
      polls++;
      if (polls === 3) fx.exec("INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service, is_sent) VALUES (50, 1, 1, 1, 'late', 'iMessage', 1); INSERT INTO chat_message_join VALUES (1, 50);");
      return reader(sql);
    }, { timeoutMs: 100, pollMs: 10, now: () => t, sleep: async (ms) => void (t += ms) });
    expect(res).toEqual({ status: "sent", chatRowId: 50, service: "imessage" });
    expect(polls).toBe(11);
    // Different text / different person never matches.
    const none = await confirmSent({ target: "+15559990000", text: "late", afterRowId: 5 }, reader, { timeoutMs: 0 });
    expect(none.status).toBe("unconfirmed");
  });
});

describe("readThread + group detection", () => {
  function threadFixture() {
    const fx = makeChatDb();
    fx.exec(`INSERT INTO handle VALUES (1, '+15551234567', 'iMessage'), (2, '+15550000002', 'iMessage');
      INSERT INTO chat VALUES (1, 'iMessage;-;+15551234567', ${STYLE_DIRECT}, '+15551234567', '', 'iMessage'),
                              (2, 'SMS;-;+15551234567', ${STYLE_DIRECT}, '+15551234567', '', 'SMS'),
                              (3, 'iMessage;+;chat42', ${STYLE_GROUP}, 'chat42', 'Avengers', 'iMessage'),
                              (4, 'iMessage;-;weird', ${STYLE_GROUP}, '+15551234567', 'group whose identifier looks like a phone', 'iMessage');
      INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service, associated_message_type, date_retracted) VALUES
        (1, 100, 0, 1, 'hey', 'iMessage', 0, 0),
        (2, 200, 1, 1, 'hi there', 'iMessage', 0, 0),
        (3, 300, 0, 1, 'sms one', 'SMS', 0, 0),
        (4, 400, 0, 1, 'Loved "hi there"', 'iMessage', 2000, 0),
        (5, 500, 0, 2, 'group msg', 'iMessage', 0, 0),
        (6, 600, 0, 1, 'in the odd group', 'iMessage', 0, 0),
        (7, 700, 0, 1, NULL, 'iMessage', 0, 1);
      INSERT INTO chat_message_join VALUES (1,1),(1,2),(2,3),(1,4),(3,5),(4,6),(1,7);`);
    return fx;
  }
  test("a handle merges the person's iMessage + SMS 1:1 chats, oldest first, skipping tapbacks/unsends and groups", async () => {
    const fx = threadFixture();
    const rows = await readThread("5551234567", 20, { readDb: directReader(fx.path) });
    expect(rows.map((r) => r.text)).toEqual(["hey", "hi there", "sms one"]);
    expect(rows.map((r) => r.fromMe)).toEqual([false, true, false]);
    expect(rows.map((r) => r.sender)).toEqual(["+15551234567", "me", "+15551234567"]);
    expect(rows.every((r) => !r.isGroup)).toBe(true);
    expect((await readThread("+15551234567", 2, { readDb: directReader(fx.path) })).map((r) => r.text)).toEqual(["hi there", "sms one"]);
  });
  test("a chat GUID reads that conversation; isGroup comes from chat.style", async () => {
    const fx = threadFixture();
    const g = await readThread("iMessage;+;chat42", 10, { readDb: directReader(fx.path) });
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ text: "group msg", isGroup: true, sender: "+15550000002", chatGuid: "iMessage;+;chat42" });
    const odd = await readThread("iMessage;-;weird", 10, { readDb: directReader(fx.path) });
    expect(odd[0]!.isGroup).toBe(true); // style 43 wins over a phone-looking identifier
    expect(await readThread("+19999999999", 10, { readDb: directReader(fx.path) })).toEqual([]);
  });
  test("inboundKind classifies tapbacks, system rows, unsends and from-me rows", () => {
    expect(inboundKind({ is_from_me: 0, item_type: 0, associated_message_type: 0, date_retracted: 0 })).toBe("message");
    expect(inboundKind({ is_from_me: 0, item_type: 0, associated_message_type: 2001, date_retracted: 0 })).toBe("tapback");
    expect(inboundKind({ is_from_me: 0, item_type: 0, associated_message_type: 3001, date_retracted: 0 })).toBe("tapback");
    expect(inboundKind({ is_from_me: 0, item_type: 0, associated_message_type: 1000, date_retracted: 0 })).toBe("associated");
    expect(inboundKind({ is_from_me: 0, item_type: 2, associated_message_type: 0, date_retracted: 0 })).toBe("system");
    expect(inboundKind({ is_from_me: 0, item_type: 0, associated_message_type: 0, date_retracted: 123 })).toBe("unsend");
    expect(inboundKind({ is_from_me: 1, item_type: 0, associated_message_type: 0, date_retracted: 0 })).toBe("from_me");
  });
});
