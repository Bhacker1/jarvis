import { describe, expect, test } from "bun:test";
import { getAllowlist, getNames, listPending, requestPairing } from "@jarvis/connectors";
import { addAllowlistWith, confirmPairingWith, normalizeCode, PairingError, replaceAllowlistWith, revokePairingWith, type PairingNotice } from "../pairing-ops";
import { fakeCtx } from "./_fake-ctx";

describe("pairing ops over a fake settings store", () => {
  test("confirm moves the sender onto the allowlist and notifies", () => {
    const ctx = fakeCtx();
    const notices: PairingNotice[] = [];
    const req = requestPairing(ctx, "telegram", "12345", { name: "Beni" });
    expect(listPending(ctx, "telegram").length).toBe(1);
    const res = confirmPairingWith(ctx, "telegram", `${req.code.slice(0, 3)} ${req.code.slice(3)}`, (n) => notices.push(n));
    expect(res).toEqual({ ok: true, target: "12345", name: "Beni" });
    expect(getAllowlist(ctx, "telegram")).toEqual(["12345"]);
    expect(getNames(ctx, "telegram")).toEqual({ "12345": "Beni" });
    expect(listPending(ctx, "telegram")).toEqual([]);
    expect(notices).toEqual([{ channel: "telegram", target: "12345", name: "Beni", status: "confirmed" }]);
    // the package also emitted channel.pairing_requested + channel.paired through ctx.emit
    expect(ctx.events.map((e) => e.type)).toEqual(["channel.pairing_requested", "channel.paired"]);
  });

  test("a UI label overrides the announced name and is stored on the allowlist entry", () => {
    const ctx = fakeCtx();
    const req = requestPairing(ctx, "telegram", "777", { name: "tg_user_777" });
    const res = confirmPairingWith(ctx, "telegram", req.code, undefined, Date.now(), "  Mum  ");
    expect(res).toEqual({ ok: true, target: "777", name: "Mum" });
    expect(getNames(ctx, "telegram")).toEqual({ "777": "Mum" });
    // a blank label leaves the announced name alone
    const req2 = requestPairing(ctx, "telegram", "778", { name: "Dad" });
    expect(confirmPairingWith(ctx, "telegram", req2.code, undefined, Date.now(), "   ").name).toBe("Dad");
  });

  test("wrong, expired and absent codes map to 404/410/404", () => {
    const ctx = fakeCtx();
    expect(() => confirmPairingWith(ctx, "telegram", "123456")).toThrow(PairingError);
    try {
      confirmPairingWith(ctx, "telegram", "123456");
    } catch (e) {
      expect((e as PairingError).status).toBe(404);
      expect((e as PairingError).reason).toBe("no_pending");
    }
    const req = requestPairing(ctx, "telegram", "1", { now: 0 });
    try {
      confirmPairingWith(ctx, "telegram", req.code === "000000" ? "000001" : "000000", undefined, 1000);
    } catch (e) {
      expect((e as PairingError).status).toBe(404);
      expect((e as PairingError).reason).toBe("invalid_code");
    }
    try {
      confirmPairingWith(ctx, "telegram", req.code, undefined, 16 * 60_000);
    } catch (e) {
      expect((e as PairingError).status).toBe(410);
    }
    expect(() => confirmPairingWith(ctx, "telegram", "12")).toThrow(/6 digits/);
    expect(normalizeCode("12-34 56")).toBe("123456");
  });

  test("revoke removes allowlisted targets, rejects pending ones, 404s otherwise", () => {
    const ctx = fakeCtx({ settings: { "channels.discord.allowlist": ["a", "b"], "channels.discord.names": { a: "A" } } });
    const notices: PairingNotice[] = [];
    expect(revokePairingWith(ctx, "discord", "a", (n) => notices.push(n))).toEqual({ ok: true, target: "a" });
    expect(getAllowlist(ctx, "discord")).toEqual(["b"]);
    expect(getNames(ctx, "discord")).toEqual({});
    requestPairing(ctx, "discord", "zzz");
    expect(revokePairingWith(ctx, "discord", "zzz", (n) => notices.push(n)).ok).toBe(true);
    expect(listPending(ctx, "discord")).toEqual([]);
    expect(() => revokePairingWith(ctx, "discord", "nobody")).toThrow(PairingError);
    expect(notices.map((n) => n.status)).toEqual(["revoked", "revoked"]);
  });

  test("direct allowlisting is idempotent; replace diffs the list", () => {
    const ctx = fakeCtx();
    const notices: PairingNotice[] = [];
    expect(addAllowlistWith(ctx, "email", "me@x.com", "Me", (n) => notices.push(n))).toEqual({ ok: true, target: "me@x.com", added: true });
    expect(addAllowlistWith(ctx, "email", "me@x.com", undefined, (n) => notices.push(n)).added).toBe(false);
    expect(notices.length).toBe(1);
    expect(replaceAllowlistWith(ctx, "email", ["me@x.com", "you@y.com"], (n) => notices.push(n))).toEqual(["me@x.com", "you@y.com"]);
    expect(replaceAllowlistWith(ctx, "email", ["you@y.com"], (n) => notices.push(n))).toEqual(["you@y.com"]);
    expect(notices.slice(1).map((n) => `${n.status}:${n.target}`)).toEqual(["confirmed:you@y.com", "revoked:me@x.com"]);
  });
});
