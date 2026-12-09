import { describe, expect, test } from "bun:test";
import type { InboundMessage } from "@jarvis/core";
import { EMAIL_SEEN_KEY, EmailChannel, inboundQuery, isAuthenticated, toInbound, type EmailDeps, type EmailSummaryLike } from "../host/email";
import { SEEN_CAP } from "../seen";
import { fakeCtx } from "./_fake-ctx";

function deps(rows: () => EmailSummaryLike[], opts: { connected?: boolean; email?: string; auth?: string } = {}) {
  const sent: { to: string; subject: string; body: string }[] = [];
  const searches: string[] = [];
  const d: EmailDeps = {
    googleStatus: () => ({ configured: true, connected: opts.connected ?? true, email: opts.email ?? "owner@gmail.com" }),
    gmailSend: async (to, subject, body) => {
      sent.push({ to, subject, body });
      return `sent-${sent.length}`;
    },
    gmailSearch: async (q) => {
      searches.push(q);
      return rows();
    },
    gmailRead: async (id) => ({ id, headers: { subject: `Subj ${id}`, "authentication-results": opts.auth ?? "mx.google.com; dkim=pass header.i=@x.com header.s=k1; spf=pass (google.com: domain of pal@x.com designates 1.2.3.4 as permitted sender) smtp.mailfrom=pal@x.com; dmarc=pass" }, text: `Full body of ${id}` }),
  };
  return { d, sent, searches };
}

const row = (id: string, from = "Pal <pal@x.com>"): EmailSummaryLike => ({ id, from, subject: `Subj ${id}`, snippet: `snippet ${id}` });

describe("email channel inbound", () => {
  test("query only includes valid allowlisted addresses", () => {
    expect(inboundQuery(["Pal@x.com", "junk", "b@y.org"])).toBe("is:unread newer_than:3d from:(pal@x.com OR b@y.org)");
    expect(inboundQuery([])).toBe("");
  });

  test("first start primes seen ids without dispatching; later polls dedupe and cap", async () => {
    let rows = [row("m1"), row("m2")];
    const { d } = deps(() => rows);
    const ctx = fakeCtx({ settings: { "channels.email.allowlist": ["pal@x.com"] } });
    const got: InboundMessage[] = [];
    const ch = new EmailChannel(d);
    await ch.start(ctx, (m) => got.push(m));
    expect(got).toEqual([]);
    expect(ctx.getSetting<string[]>(EMAIL_SEEN_KEY, [])).toEqual(["m1", "m2"]);
    expect(ctx.timers.length).toBe(1);

    rows = [row("m1"), row("m3"), row("m4", "Stranger <who@else.com>")];
    expect(await ch.pollOnce()).toBe(1);
    expect(got.length).toBe(1);
    expect(got[0]!.channel).toBe("email");
    expect(got[0]!.senderId).toBe("pal@x.com");
    expect(got[0]!.senderName).toBe("Pal");
    expect(got[0]!.text).toBe("Subject: Subj m3\n\nFull body of m3");
    expect((got[0]!.raw as { messageId: string }).messageId).toBe("m3");
    // the stranger was remembered (so it is not re-examined) but never dispatched
    expect(ctx.getSetting<string[]>(EMAIL_SEEN_KEY, [])).toEqual(["m1", "m2", "m3", "m4"]);

    // same rows again → nothing new
    expect(await ch.pollOnce()).toBe(0);
    expect(got.length).toBe(1);

    // flood: the seen list is capped at SEEN_CAP
    rows = Array.from({ length: 20 }, (_, i) => row(`f${i}`));
    for (let i = 0; i < 15; i++) {
      await ch.pollOnce();
      rows = rows.map((r) => ({ ...r, id: r.id + "x" }));
    }
    expect((ctx.getSetting(EMAIL_SEEN_KEY, []) as string[]).length).toBeLessThanOrEqual(SEEN_CAP);
    ch.stop();
    expect(ctx.timers[0]!.stopped).toBe(true);
  });

  test("a restart does not re-prime, so mail that arrived while down is handled", async () => {
    const { d } = deps(() => [row("new1")]);
    const ctx = fakeCtx({ settings: { "channels.email.allowlist": ["pal@x.com"], [EMAIL_SEEN_KEY]: ["old"] } });
    const got: InboundMessage[] = [];
    const ch = new EmailChannel(d);
    await ch.start(ctx, (m) => got.push(m));
    expect(got).toEqual([]); // start itself never dispatches; the interval does
    ctx.tick();
    await new Promise((r) => setTimeout(r, 5));
    expect(got.map((m) => (m.raw as { messageId: string }).messageId)).toEqual(["new1"]);
  });

  test("a failed prime poll never replays old unread mail: the next poll primes instead", async () => {
    let fail = true;
    const { d } = deps(() => {
      if (fail) throw new Error("429");
      return [row("o1"), row("o2"), row("o3")];
    });
    const ctx = fakeCtx({ settings: { "channels.email.allowlist": ["pal@x.com"] } });
    const got: InboundMessage[] = [];
    const ch = new EmailChannel(d);
    await ch.start(ctx, (m) => got.push(m));
    expect(ctx.getSetting<unknown>(EMAIL_SEEN_KEY, null)).toBeNull();
    fail = false;
    expect(await ch.pollOnce(false)).toBe(0);
    expect(got).toEqual([]);
    expect(ctx.getSetting<string[]>(EMAIL_SEEN_KEY, [])).toEqual(["o1", "o2", "o3"]);
  });

  test("mail that Gmail did not authenticate for the allowlisted sender is ignored", async () => {
    let rows = [row("m1")];
    const { d } = deps(() => rows, { auth: "mx.google.com; dkim=fail header.i=@x.com; spf=softfail smtp.mailfrom=pal@x.com; dmarc=fail" });
    const ctx = fakeCtx({ settings: { "channels.email.allowlist": ["pal@x.com"] } });
    const got: InboundMessage[] = [];
    const ch = new EmailChannel(d);
    await ch.start(ctx, (m) => got.push(m));
    rows = [row("m1"), row("spoof")];
    expect(await ch.pollOnce()).toBe(0);
    expect(got).toEqual([]);
    expect(ctx.getSetting<string[]>(EMAIL_SEEN_KEY, [])).toEqual(["m1", "spoof"]);

    expect(isAuthenticated(null, "pal@x.com")).toBe(false);
    expect(isAuthenticated({ id: "a", headers: {}, text: "" }, "pal@x.com")).toBe(false);
    expect(isAuthenticated({ id: "a", headers: { "authentication-results": "mx.google.com; dkim=pass header.i=@evil.com; spf=pass smtp.mailfrom=bounce@evil.com" }, text: "" }, "pal@x.com")).toBe(false);
    expect(isAuthenticated({ id: "a", headers: { "authentication-results": "mx.google.com; dkim=pass header.i=@mail.x.com header.s=s1" }, text: "" }, "pal@x.com")).toBe(true);
    expect(isAuthenticated({ id: "a", headers: { "authentication-results": "mx.google.com; spf=pass (ok) smtp.mailfrom=pal@x.com; dmarc=pass" }, text: "" }, "pal@x.com")).toBe(true);
    expect(isAuthenticated({ id: "a", headers: { "authentication-results": "mx.google.com; spf=pass smtp.mailfrom=pal@x.com; dmarc=fail" }, text: "" }, "pal@x.com")).toBe(false);
  });

  test("polling is skipped when Google is disconnected or nobody is allowlisted", async () => {
    const { d, searches } = deps(() => [row("x")], { connected: false });
    const ch = new EmailChannel(d);
    const ctx = fakeCtx({ settings: { "channels.email.allowlist": ["pal@x.com"] } });
    await ch.start(ctx, () => {});
    expect(await ch.pollOnce()).toBe(0);
    expect(searches).toEqual([]);
    const { d: d2, searches: s2 } = deps(() => [row("x")]);
    const ch2 = new EmailChannel(d2);
    await ch2.start(fakeCtx(), () => {});
    expect(await ch2.pollOnce()).toBe(0);
    expect(s2).toEqual([]);
  });

  test("toInbound falls back to the snippet and skips a duplicated subject", () => {
    const m = toInbound(row("z", "bare@x.com"), null);
    expect(m.text).toBe("Subject: Subj z\n\nsnippet z");
    expect(m.senderName).toBeUndefined();
    const m2 = toInbound({ id: "q", from: "a@b.c", subject: "Hello", snippet: "" }, { id: "q", headers: { subject: "Hello" }, text: "hello there" });
    expect(m2.text).toBe("hello there");
  });
});

describe("email channel outbound", () => {
  test("status reflects Google + allowlist", async () => {
    const { d } = deps(() => []);
    const ch = new EmailChannel(d);
    const ctx = fakeCtx();
    expect((await ch.status(ctx)).state).toBe("ready");
    expect((await ch.status(ctx)).detail).toMatch(/no allowed senders/);
    const { d: off } = deps(() => [], { connected: false });
    const s = await new EmailChannel(off).status(ctx);
    expect(s.state).toBe("needs_setup");
    expect(s.missing).toEqual(["google"]);
  });

  test("send resolves targets: reply sender → owner mailbox → first allowlisted; rejects strangers", async () => {
    const { d, sent } = deps(() => []);
    const ch = new EmailChannel(d);
    const ctx = fakeCtx({ settings: { "channels.email.allowlist": ["pal@x.com", "two@x.com"] } });
    await ch.start(ctx, () => {});
    await ch.send(undefined, { text: "Plan\n\n- **one**\n- two" });
    // No explicit recipient: the owner's own mailbox, never whoever was allowlisted first.
    expect(sent[0]).toEqual({ to: "owner@gmail.com", subject: "Plan", body: "Plan\n\n• one\n• two" });
    await ch.send(undefined, { text: "Done.", replyTo: { channel: "email", senderId: "Two@x.com", text: "do it", raw: { subject: "Task" } } });
    expect(sent[1]).toEqual({ to: "two@x.com", subject: "Re: Task", body: "Done." });
    await ch.send("OWNER@gmail.com", { text: "to myself" });
    expect(sent[2]!.to).toBe("owner@gmail.com");
    expect(sent[2]!.subject).toBe("JARVIS");
    await expect(ch.send("stranger@evil.com", { text: "hi" })).rejects.toThrow(/allowlist/);
    await expect(ch.send("not-an-address", { text: "hi" })).rejects.toThrow(/not an e-mail address/);
    await ch.send(undefined, { text: "with pic", images: [{ mediaType: "image/png", dataBase64: "AAAA" }] });
    expect(sent[3]!.body).toMatch(/1 image omitted/);
    expect(JSON.stringify(sent)).not.toContain("AAAA");
  });

  test("send with nobody allowlisted goes to the owner's own mailbox; unstarted channel throws clearly", async () => {
    const { d, sent } = deps(() => []);
    const ch = new EmailChannel(d);
    await expect(ch.send(undefined, { text: "x" })).rejects.toThrow(/not been started/);
    await ch.start(fakeCtx(), () => {});
    await ch.send(undefined, { text: "ping" });
    expect(sent[0]!.to).toBe("owner@gmail.com");
    const { d: off } = deps(() => [], { connected: false });
    const ch2 = new EmailChannel(off);
    await ch2.start(fakeCtx(), () => {});
    await expect(ch2.send(undefined, { text: "x" })).rejects.toThrow(/not connected/);
  });
});
