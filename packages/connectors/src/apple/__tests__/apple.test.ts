import { describe, expect, test } from "bun:test";
import { makeTestCtx, resultText } from "../../_util/sys-test-ctx";
import { appleConnectors } from "..";
import { chatDbReadable } from "../messages";
import { buildAppendScript, toNotesHtml } from "../notes";
import { buildPlaylistScript } from "../music";
import { buildCompleteScript } from "../reminders";
import { cleanLabel, parseHits } from "../contacts";
import { buildCreateScript as buildReminderScript } from "../reminders";
import { buildCreateScript as buildEventScript } from "../calendar_app";
import { buildSendScript as buildMailSend } from "../mail";
import { buildIMessageSendScript as buildMsgSend } from "../../_util/imessage-send";

const { connectorCtx, toolCtx } = makeTestCtx();

describe("apple connector status (this Mac)", () => {
  test("every bundled Apple app is detected and reports ready with permission notes", async () => {
    for (const c of appleConnectors) {
      const s = await c.status(connectorCtx);
      expect(`${c.id}:${s.state}`).toBe(`${c.id}:ready`);
      expect(s.detail ?? "").not.toBe("");
      expect(c.requirements.some((r) => r.kind === "permission")).toBe(true);
    }
  });
  test("messages status explains chat.db readability", async () => {
    const m = appleConnectors.find((c) => c.id === "messages")!;
    const s = await m.status(connectorCtx);
    const db = chatDbReadable();
    if (db.ok) expect(s.detail).toContain("Reading ready");
    else {
      expect(s.detail).toContain("Reading unavailable");
      expect(s.missing).toContain("permission.full_disk_access");
    }
  });
});

describe("script escaping", () => {
  test("quotes and backslashes in user text are escaped in generated scripts", () => {
    const s = buildMsgSend("+1555", 'say "hi" \\ bye', "imessage");
    expect(s).toContain('send "say \\"hi\\" \\\\ bye" to theBuddy');
    const m = buildMailSend({ to: ["a@b.com"], subject: 'Re: "quote"', body: "x" });
    expect(m).toContain('subject:"Re: \\"quote\\""');
  });
  test("dates are built locale-independently", () => {
    const d = new Date(2026, 9, 2, 9, 30, 0);
    const s = buildReminderScript({ name: "n", priority: "none" }, d);
    expect(s).toContain("__mkdate(2026, 10, 2, 34200)");
    const e = buildEventScript({ title: "t", start: "x", durationMinutes: 60, allDay: false }, d, new Date(2026, 9, 2, 10, 30));
    expect(e).toContain("start date:(my __mkdate(2026, 10, 2, 34200))");
    expect(e).toContain("end date:(my __mkdate(2026, 10, 2, 37800))");
  });
});

describe("pure helpers", () => {
  test("toNotesHtml escapes and preserves blank lines", () => {
    expect(toNotesHtml("a <b>\n\nc & d")).toBe("<div>a &lt;b&gt;</div><div><br></div><div>c &amp; d</div>");
  });
  test("contacts label cleanup and hit parsing", () => {
    expect(cleanLabel("_$!<Mobile>!$_")).toBe("mobile");
    expect(cleanLabel("work")).toBe("work");
    const hits = parseHits([["Jane Doe", "ACME", "_$!<Mobile>!$_=+1 555|work=+1 666", "home=j@x.com", "1990-05-04T00:00:00"]]);
    expect(hits[0]!.phones).toEqual([
      { label: "mobile", value: "+1 555" },
      { label: "work", value: "+1 666" },
    ]);
    expect(hits[0]!.emails[0]!.value).toBe("j@x.com");
    expect(hits[0]!.birthday).toBe("1990-05-04");
  });
});

describe("input guards (no osascript executed)", () => {
  const tool = (name: string) => appleConnectors.flatMap((c) => c.tools(connectorCtx)).find((t) => t.name === name)!;
  test("send_imessage rejects a name instead of a handle", async () => {
    const r = await tool("send_imessage").run(toolCtx, { to: "Mom", text: "hi" });
    expect(r.isError).toBe(true);
    expect(resultText(r)).toContain("contacts_search");
  });
  test("verifier: send_imessage refuses while the imessage.enabled kill switch is off (default)", async () => {
    const r = await tool("send_imessage").run(toolCtx, { to: "+15551234567", text: "hi" });
    expect(r.isError).toBe(true);
    expect(resultText(r)).toContain("kill switch");
  });
  test("reminders_create rejects an unparseable due date", async () => {
    const r = await tool("reminders_create").run(toolCtx, { name: "x", due: "whenever" });
    expect(r.isError).toBe(true);
  });
  test("calendar_app_create_event rejects end before start", async () => {
    const r = await tool("calendar_app_create_event").run(toolCtx, { title: "x", start: "2026-10-02 10:00", end: "2026-10-02 09:00" });
    expect(r.isError).toBe(true);
    expect(resultText(r)).toContain("End must be after start");
  });
  test("finder_move_to_trash refuses protected and missing paths", async () => {
    expect((await tool("finder_move_to_trash").run(toolCtx, { paths: ["/System"] })).isError).toBe(true);
    expect((await tool("finder_move_to_trash").run(toolCtx, { paths: ["/tmp/definitely-missing-xyz"] })).isError).toBe(true);
  });
  test("send_mail validates addresses via schema", async () => {
    const r = await tool("send_mail").run(toolCtx, { to: ["not-an-email"], subject: "s", body: "b" });
    expect(r.isError).toBe(true);
    expect(resultText(r)).toContain("Invalid input");
  });
});

describe("AppleScript error lines never break out of the string literal", () => {
  const evil = 'x\\" & (do shell script "id") --';
  test("notes/reminders/music escape backslashes in the not-found message", () => {
    for (const script of [buildAppendScript({ title: evil, text: "t" } as never), buildCompleteScript({ name: evil } as never), buildPlaylistScript({ name: evil, shuffle: false } as never)]) {
      expect(script).not.toContain('do shell script "id"');
      expect(script).toContain('\\\\\\"');
    }
  });
});
