import { describe, expect, test } from "bun:test";
import { makeTestCtx } from "../../_util/sys-test-ctx";
import { addToAllowlist, confirmPairing, createPairingManager, generatePairingCode, getAllowlist, getNames, isAllowed, listPending, PAIRING_REISSUE_MS, PAIRING_TTL_MS, pairingReplyText, rejectPending, requestPairing, revokePairing } from "../pairing";

describe("pairing code lifecycle", () => {
  test("codes are six digits", () => {
    for (let i = 0; i < 50; i++) expect(generatePairingCode()).toMatch(/^\d{6}$/);
  });

  test("request → confirm → allowlisted; pending cleared; events emitted", () => {
    const { connectorCtx: ctx, events, settings } = makeTestCtx();
    const req = requestPairing(ctx, "telegram", "12345", { name: "Tony", now: 1_000_000 });
    expect(req.issued).toBe(true);
    expect(req.alreadyAllowed).toBe(false);
    expect(req.code).toMatch(/^\d{6}$/);
    expect(settings.get("channels.telegram.pending")).toEqual({ "12345": { code: req.code, ts: 1_000_000, name: "Tony" } });
    expect(listPending(ctx, "telegram", 1_000_001)).toEqual([{ senderId: "12345", code: req.code, ts: 1_000_000, name: "Tony" }]);
    expect(events[0]).toMatchObject({ type: "channel.pairing_requested", source: "channel:telegram", data: { channel: "telegram", senderId: "12345", code: req.code } });
    expect(isAllowed(ctx, "telegram", "12345")).toBe(false);

    expect(confirmPairing(ctx, "telegram", "000000", 1_000_002)).toEqual({ ok: false, reason: "invalid_code" });
    const ok = confirmPairing(ctx, "telegram", ` ${req.code.slice(0, 3)} ${req.code.slice(3)} `, 1_000_002);
    expect(ok).toEqual({ ok: true, senderId: "12345", name: "Tony" });
    expect(getAllowlist(ctx, "telegram")).toEqual(["12345"]);
    expect(getNames(ctx, "telegram")).toEqual({ "12345": "Tony" });
    expect(settings.get("channels.telegram.pending")).toEqual({});
    expect(events.some((e) => e.type === "channel.paired")).toBe(true);
    expect(requestPairing(ctx, "telegram", "12345")).toEqual({ code: "", issued: false, alreadyAllowed: true });
    expect(pairingReplyText("123456")).toContain("Pairing code: 123456");
  });

  test("repeated messages reuse the fresh code; a new code is issued after the reissue window", () => {
    const { connectorCtx: ctx, events } = makeTestCtx();
    const a = requestPairing(ctx, "discord", "user:1", { now: 0 });
    const b = requestPairing(ctx, "discord", "user:1", { now: PAIRING_REISSUE_MS - 1 });
    expect(b).toEqual({ code: a.code, issued: false, alreadyAllowed: false });
    expect(events.length).toBe(1);
    const c = requestPairing(ctx, "discord", "user:1", { now: PAIRING_REISSUE_MS + 1 });
    expect(c.issued).toBe(true);
    expect(listPending(ctx, "discord", PAIRING_REISSUE_MS + 2).length).toBe(1); // replaced, not duplicated
  });

  test("expired codes are rejected as expired and pruned", () => {
    const { connectorCtx: ctx } = makeTestCtx();
    const r = requestPairing(ctx, "slack", "U1", { now: 0 });
    expect(confirmPairing(ctx, "slack", r.code, PAIRING_TTL_MS + 1)).toEqual({ ok: false, reason: "expired" });
    expect(listPending(ctx, "slack", PAIRING_TTL_MS + 1)).toEqual([]);
    expect(confirmPairing(makeTestCtx().connectorCtx, "slack", "123456")).toEqual({ ok: false, reason: "no_pending" });
  });

  test("two senders pending at once: confirming one leaves the other", () => {
    const { connectorCtx: ctx } = makeTestCtx();
    const a = requestPairing(ctx, "imessage", "+15550001", { now: 0 });
    const b = requestPairing(ctx, "imessage", "+15550002", { now: 0 });
    expect(a.code).not.toBe(b.code);
    expect(confirmPairing(ctx, "imessage", b.code, 10)).toMatchObject({ ok: true, senderId: "+15550002" });
    expect(listPending(ctx, "imessage", 10).map((p) => p.senderId)).toEqual(["+15550001"]);
    rejectPending(ctx, "imessage", "+15550001");
    expect(listPending(ctx, "imessage", 10)).toEqual([]);
  });

  test("revoke + direct add + manager facade", () => {
    const { connectorCtx: ctx } = makeTestCtx();
    const pm = createPairingManager(ctx);
    pm.add("sms", "+15551234567", "Me");
    expect(pm.allowlist("sms")).toEqual(["+15551234567"]);
    expect(pm.names("sms")).toEqual({ "+15551234567": "Me" });
    expect(pm.isAllowed("sms", "+15551234567")).toBe(true);
    expect(pm.revoke("sms", "+15551234567")).toBe(true);
    expect(pm.revoke("sms", "+15551234567")).toBe(false);
    expect(pm.allowlist("sms")).toEqual([]);
    expect(pm.names("sms")).toEqual({});
    addToAllowlist(ctx, "sms", "+1");
    expect(revokePairing(ctx, "sms", "+1")).toBe(true);
  });

  test("garbage in settings is tolerated", () => {
    const { connectorCtx: ctx } = makeTestCtx({ settings: { "channels.telegram.pending": "nonsense", "channels.telegram.allowlist": { not: "a list" } } });
    expect(getAllowlist(ctx, "telegram")).toEqual([]);
    expect(listPending(ctx, "telegram")).toEqual([]);
    expect(requestPairing(ctx, "telegram", "1").issued).toBe(true);
  });
});
