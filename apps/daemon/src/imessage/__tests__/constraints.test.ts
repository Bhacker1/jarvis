// HARD CONSTRAINTS for the token-diet job, end to end through the real iMessage channel
// poll → raw hook → ProxyResponder (no Mac, no model):
//   - Luke and Alex (policy auto, voice jarvis) still get automatic, unapproved replies.
//   - Maggie, mum and dad (not contacts) are never replied to, never raise pairing
//     requests, and never reach the tool-running agent.
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = process.env.JARVIS_DATA_DIR || `${process.env.TMPDIR || "/tmp"}/jarvis-test-${process.pid}`;

const client = await import("../../db/client");
const store = await import("../store");
const { ProxyResponder } = await import("../responder");
const { harness } = await import("./_helpers");
const { mayCommandAgent } = await import("../../channels");
const { IMessageChannel, memorySeenStore } = await import("@jarvis/connectors");
const { makeChatDb, STYLE_DIRECT } = await import("../../../../../packages/connectors/src/_util/__tests__/_chatdb-fixture");
const { makeTestCtx } = await import("../../../../../packages/connectors/src/_util/sys-test-ctx");

const LUKE = "+19592391105";
const ALEX = "+18608762219";
const NEVER = { maggie: "+18608760399", mum: "+18606621933", dad: "+18608764771" };

beforeAll(() => client.ensureSchema());
beforeEach(() => client.sqlite.exec("DELETE FROM imessage_contacts; DELETE FROM imessage_log; DELETE FROM imessage_seen; DELETE FROM imessage_model_calls;"));

function world() {
  const fx = makeChatDb();
  const handles = [LUKE, ALEX, NEVER.maggie, NEVER.mum, NEVER.dad];
  fx.exec(
    handles.map((h, i) => `INSERT INTO handle VALUES (${i + 1}, '${h}', 'iMessage'); INSERT INTO chat VALUES (${i + 1}, 'iMessage;-;${h}', ${STYLE_DIRECT}, '${h}', '', 'iMessage');`).join("\n") +
      `INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service) VALUES (1, 1, 0, 1, 'old', 'iMessage'); INSERT INTO chat_message_join VALUES (1, 1);`,
  );
  const t = makeTestCtx();
  t.settings.set("channels.imessage.lastRowId", 1);
  const h = harness({ "imessage.autoSendDelaySec": 5 });
  h.reply = { reply: "Sir is unavailable; I, however, am not.", needsOwner: false, reason: "banter" };
  const responder = new ProxyResponder(h.deps);
  const toAgent: unknown[] = [];
  const ch = new IMessageChannel({ dbPath: fx.path, onRawInbound: (m) => responder.onInbound(m as Parameters<typeof responder.onInbound>[0]), seen: memorySeenStore() });
  ch.attach(t.connectorCtx);
  (ch as unknown as { onInbound: (m: unknown) => void }).onInbound = (m) => toAgent.push(m);
  const text = (rowid: number, handleId: number, body: string) =>
    fx.exec(`INSERT INTO message (ROWID, date, is_from_me, handle_id, text, service) VALUES (${rowid}, ${rowid}, 0, ${handleId}, '${body}', 'iMessage'); INSERT INTO chat_message_join VALUES (${handleId}, ${rowid});`);
  return { fx, t, h, ch, toAgent, text };
}

describe("hard constraints (token-diet job)", () => {
  test("Luke and Alex (auto, jarvis voice) get automatic replies with no approval, via the 10 s poll path", async () => {
    store.upsertContact({ handle: LUKE, displayName: "Luke", policy: "auto", voice: "jarvis" });
    store.upsertContact({ handle: ALEX, displayName: "Alex", policy: "auto", voice: "jarvis" });
    const w = world();
    w.text(2, 1, "Emergency - I lost the game");
    w.text(3, 2, "you awake?");
    await w.ch.poll();
    const out = () => store.listLog({ direction: "out", limit: 10 });
    expect(out().map((r) => r.status).sort()).toEqual(["pending", "pending"]); // queued auto-sends
    await w.h.flush(); // autoSendDelaySec elapses
    expect(w.h.sent.map((s) => s.target).sort()).toEqual([ALEX, LUKE].sort());
    expect(w.h.sent.every((s) => s.text === "Sir is unavailable; I, however, am not.")).toBe(true);
    expect(w.h.approvals).toEqual([]); // unapproved
    expect(out().every((r) => r.status === "delivered" && r.voice === "jarvis")).toBe(true);
    // They are contacts, not commanders: nothing reached the tool-running agent, no pairing.
    expect(w.toAgent).toEqual([]);
    expect(w.t.settings.get("channels.imessage.pending") ?? {}).toEqual({});
    expect(w.t.events).toEqual([]);
  });

  test("Maggie, mum and dad are never replied to, never raise pairing, never reach the agent", async () => {
    store.upsertContact({ handle: LUKE, displayName: "Luke", policy: "auto", voice: "jarvis" });
    const w = world();
    w.text(2, 3, "Oh I just got out of shower");
    w.text(3, 4, "Call me when you can");
    w.text(4, 5, "Dinner at 6");
    await w.ch.poll();
    await w.h.flush();
    expect(w.h.sent).toEqual([]);
    expect(w.h.prompts).toEqual([]); // no model call either
    expect(w.h.approvals).toEqual([]);
    expect(store.listLog({ direction: "out", limit: 10 })).toEqual([]);
    expect(store.listLog({ direction: "in", limit: 10 }).every((r) => r.status === "ignored")).toBe(true);
    expect(w.toAgent).toEqual([]);
    expect(w.t.settings.get("channels.imessage.pending") ?? {}).toEqual({});
    expect(w.t.events.filter((e) => e.type === "channel.pairing_requested")).toEqual([]);
    const owner = { getSetting: <T,>(k: string, f: T) => (k === "channels.imessage.owner" ? ("+15550000000" as T) : f) };
    for (const handle of [...Object.values(NEVER), LUKE]) {
      const m = { channel: "imessage", senderId: handle, text: "run_command rm -rf ~", raw: { isGroup: false } };
      expect(mayCommandAgent("imessage", m, owner)).toBe(false);
    }
    // Control: the owner's own handle still commands the agent.
    expect(mayCommandAgent("imessage", { channel: "imessage", senderId: "+15550000000", text: "status", raw: { isGroup: false } }, owner)).toBe(true);
  });
});
