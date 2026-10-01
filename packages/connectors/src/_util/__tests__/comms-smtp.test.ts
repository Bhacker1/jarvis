import { describe, expect, test } from "bun:test";
import {
  base64Lines,
  buildMimeMessage,
  dotStuff,
  encodeHeaderText,
  formatAddress,
  parseAddress,
  parseSmtpReplies,
  resolveSecurity,
  runSmtpSession,
  SmtpError,
  type SmtpReply,
  type SmtpTransport,
} from "../comms-smtp";

describe("MIME building", () => {
  test("plain text message has the required headers, CRLF endings and base64 body", () => {
    const m = buildMimeMessage({
      from: "JARVIS <jarvis@example.com>",
      to: ["Tony Stark <tony@stark.com>", "pepper@stark.com"],
      cc: ["happy@stark.com"],
      bcc: ["secret@stark.com"],
      subject: "Status report",
      text: "All systems nominal.\nNothing to report.",
      date: new Date("2026-10-01T12:00:00Z"),
      messageId: "<test@example.com>",
    });
    const [head, body] = m.raw.split("\r\n\r\n");
    expect(head).toContain('From: "JARVIS" <jarvis@example.com>');
    expect(head).toContain('To: "Tony Stark" <tony@stark.com>, pepper@stark.com');
    expect(head).toContain("Cc: happy@stark.com");
    expect(head).not.toContain("secret@stark.com"); // bcc never in headers
    expect(head).toContain("Subject: Status report");
    expect(head).toContain("Date: Thu, 01 Oct 2026 12:00:00 +0000");
    expect(head).toContain("Message-ID: <test@example.com>");
    expect(head).toContain("MIME-Version: 1.0");
    expect(head).toContain('Content-Type: text/plain; charset="utf-8"');
    expect(head).toContain("Content-Transfer-Encoding: base64");
    expect(m.raw.includes("\n") && !m.raw.replace(/\r\n/g, "").includes("\n")).toBe(true); // only CRLF
    expect(Buffer.from(body!.trim(), "base64").toString("utf8")).toBe("All systems nominal.\r\nNothing to report.");
    expect(m.envelopeFrom).toBe("jarvis@example.com");
    expect(m.envelopeTo).toEqual(["tony@stark.com", "pepper@stark.com", "happy@stark.com", "secret@stark.com"]);
  });

  test("html produces multipart/alternative with both parts", () => {
    const m = buildMimeMessage({ from: "a@b.co", to: ["c@d.co"], subject: "x", text: "hi", html: "<p>hi</p>" });
    const boundary = /boundary="([^"]+)"/.exec(m.raw)?.[1];
    expect(boundary).toBeTruthy();
    expect(m.raw).toContain("Content-Type: multipart/alternative");
    expect(m.raw.split(`--${boundary}`).length).toBe(4); // open, between, close(--)
    expect(m.raw).toContain('Content-Type: text/html; charset="utf-8"');
    expect(m.raw.trimEnd().endsWith(`--${boundary}--`)).toBe(true);
  });

  test("non-ASCII subject and names are RFC 2047 encoded", () => {
    expect(encodeHeaderText("Hello")).toBe("Hello");
    const enc = encodeHeaderText("Café ☕");
    expect(enc.startsWith("=?UTF-8?B?") && enc.endsWith("?=")).toBe(true);
    expect(Buffer.from(enc.slice(10, -2), "base64").toString("utf8")).toBe("Café ☕");
    expect(formatAddress({ address: "x@y.z", name: "Zoë" })).toMatch(/^=\?UTF-8\?B\?.*\?= <x@y\.z>$/);
    expect(formatAddress({ address: "x@y.z", name: 'Q "quoted"' })).toBe('"Q \\"quoted\\"" <x@y.z>');
  });

  test("addresses are validated and parsed", () => {
    expect(parseAddress(" a@b.com ")).toEqual({ address: "a@b.com" });
    expect(parseAddress("Name Here <n@h.io>")).toEqual({ address: "n@h.io", name: "Name Here" });
    expect(() => parseAddress("nope")).toThrow(/Invalid email/);
    expect(() => buildMimeMessage({ from: "a@b.co", to: [], subject: "", text: "" })).toThrow(/recipient/);
  });

  test("base64 lines wrap at 76 chars; dot stuffing doubles leading dots", () => {
    const b = base64Lines("x".repeat(200));
    for (const l of b.split("\r\n")) expect(l.length).toBeLessThanOrEqual(76);
    expect(Buffer.from(b.replace(/\r\n/g, ""), "base64").toString()).toBe("x".repeat(200));
    expect(dotStuff("a\r\n.b\r\n..c\r\nd.")).toBe("a\r\n..b\r\n...c\r\nd.");
  });
});

describe("SMTP reply parsing", () => {
  test("single and multi-line replies, partial buffers", () => {
    const one = parseSmtpReplies("220 mail.example.com ESMTP\r\n");
    expect(one.replies).toEqual([{ code: 220, lines: ["mail.example.com ESMTP"], text: "mail.example.com ESMTP" }]);
    expect(one.rest).toBe("");
    const partial = parseSmtpReplies("250-mail.example.com\r\n250-STARTTLS\r\n250-AUTH PLAIN LOG");
    expect(partial.replies).toEqual([]);
    expect(partial.rest).toBe("250-mail.example.com\r\n250-STARTTLS\r\n250-AUTH PLAIN LOG");
    const full = parseSmtpReplies(partial.rest + "IN\r\n250 SIZE 1000\r\n354 go\r\n");
    expect(full.replies.length).toBe(2);
    expect(full.replies[0]!.code).toBe(250);
    expect(full.replies[0]!.lines).toEqual(["mail.example.com", "STARTTLS", "AUTH PLAIN LOGIN", "SIZE 1000"]);
    expect(full.replies[1]!.code).toBe(354);
    expect(full.rest).toBe("");
  });
  test("security resolution", () => {
    expect(resolveSecurity(465)).toEqual({ implicitTls: true, starttls: "off" });
    expect(resolveSecurity(587)).toEqual({ implicitTls: false, starttls: "required" });
    expect(resolveSecurity(25, "none")).toEqual({ implicitTls: false, starttls: "opportunistic" });
    expect(resolveSecurity(2525, "tls")).toEqual({ implicitTls: true, starttls: "off" });
  });
});

/** Scripted fake server: a list of [expectedCommandPrefix | null, replyText]. */
function fakeTransport(script: { expect?: RegExp; reply: string }[], opts: { tlsOk?: boolean } = {}) {
  const sent: string[] = [];
  let tlsCalls = 0;
  let closed = false;
  const queue = [...script];
  let pendingReply: SmtpReply | null = null;
  const toReply = (txt: string): SmtpReply => parseSmtpReplies(txt.endsWith("\r\n") ? txt : txt + "\r\n").replies[0]!;
  // Greeting is consumed by the first readReply without a write.
  const t: SmtpTransport = {
    write(data) {
      sent.push(data);
      const step = queue.shift();
      if (!step) throw new Error(`unexpected write: ${data}`);
      if (step.expect && !step.expect.test(data)) throw new Error(`expected ${step.expect} got ${JSON.stringify(data.slice(0, 60))}`);
      pendingReply = toReply(step.reply);
    },
    async readReply() {
      if (pendingReply) {
        const r = pendingReply;
        pendingReply = null;
        return r;
      }
      const step = queue.shift();
      if (!step) throw new Error("server closed");
      return toReply(step.reply);
    },
    async startTls() {
      tlsCalls++;
      if (opts.tlsOk === false) throw new Error("handshake failed");
    },
    close() {
      closed = true;
    },
  };
  return { t, sent, get tlsCalls() { return tlsCalls; }, get closed() { return closed; } };
}

describe("SMTP session dialog", () => {
  const msg = buildMimeMessage({ from: "j@ex.com", to: ["t@ex.com"], subject: "s", text: ".leading dot\nok", messageId: "<m@ex.com>", date: new Date(0) });

  test("STARTTLS + AUTH PLAIN + DATA happy path", async () => {
    const f = fakeTransport([
      { reply: "220 smtp.ex.com ESMTP" },
      { expect: /^EHLO jarvis\.local\r\n$/, reply: "250-smtp.ex.com\r\n250-STARTTLS\r\n250 AUTH LOGIN PLAIN" },
      { expect: /^STARTTLS\r\n$/, reply: "220 go ahead" },
      { expect: /^EHLO /, reply: "250-smtp.ex.com\r\n250 AUTH PLAIN LOGIN" },
      { expect: /^AUTH PLAIN /, reply: "235 ok" },
      { expect: /^MAIL FROM:<j@ex\.com>\r\n$/, reply: "250 ok" },
      { expect: /^RCPT TO:<t@ex\.com>\r\n$/, reply: "250 ok" },
      { expect: /^DATA\r\n$/, reply: "354 end with ." },
      { expect: /\r\n\.\r\n$/, reply: "250 queued as 42" },
      { expect: /^QUIT\r\n$/, reply: "221 bye" },
    ]);
    const r = await runSmtpSession(f.t, { starttls: "required", user: "j@ex.com", pass: "pw", from: msg.envelopeFrom, rcpts: msg.envelopeTo, data: msg.raw });
    expect(r).toEqual({ accepted: "queued as 42", tls: true, authMethod: "PLAIN" });
    expect(f.tlsCalls).toBe(1);
    expect(f.closed).toBe(true);
    const auth = f.sent.find((s) => s.startsWith("AUTH PLAIN "))!;
    expect(Buffer.from(auth.slice(11).trim(), "base64").toString()).toBe("\u0000j@ex.com\u0000pw");
    // The payload is dot-stuffed and the terminator follows a CRLF.
    const payload = f.sent[f.sent.length - 2]!;
    expect(payload.endsWith(msg.raw.endsWith("\r\n") ? "\r\n.\r\n" : "\r\n\r\n.\r\n")).toBe(true);
  });

  test("AUTH LOGIN when PLAIN is not offered; implicit TLS skips STARTTLS", async () => {
    const f = fakeTransport([
      { reply: "220 hi" },
      { expect: /^EHLO /, reply: "250-x\r\n250 AUTH LOGIN" },
      { expect: /^AUTH LOGIN\r\n$/, reply: "334 VXNlcm5hbWU6" },
      { expect: new RegExp(`^${Buffer.from("user").toString("base64")}\r\n$`), reply: "334 UGFzc3dvcmQ6" },
      { expect: new RegExp(`^${Buffer.from("secret").toString("base64")}\r\n$`), reply: "235 ok" },
      { expect: /^MAIL FROM/, reply: "250 ok" },
      { expect: /^RCPT TO/, reply: "250 ok" },
      { expect: /^DATA/, reply: "354 ok" },
      { reply: "250 ok" },
      { expect: /^QUIT/, reply: "221 bye" },
    ]);
    const r = await runSmtpSession(f.t, { starttls: "off", user: "user", pass: "secret", from: "a@b.c", rcpts: ["d@e.f"], data: "Subject: x\r\n\r\nbody\r\n" });
    expect(r.authMethod).toBe("LOGIN");
    expect(r.tls).toBe(false);
    expect(f.tlsCalls).toBe(0);
  });

  test("required STARTTLS fails when the server does not offer it (no credentials sent)", async () => {
    const f = fakeTransport([{ reply: "220 hi" }, { expect: /^EHLO /, reply: "250 plain-only" }]);
    await expect(runSmtpSession(f.t, { starttls: "required", user: "u", pass: "p", from: "a@b.c", rcpts: ["d@e.f"], data: "x" })).rejects.toThrow(/does not offer STARTTLS/);
    expect(f.sent.some((s) => s.startsWith("AUTH"))).toBe(false);
    expect(f.closed).toBe(true);
  });

  test("535 on AUTH gives an app-password hint; rejected recipient names the step", async () => {
    const bad = fakeTransport([{ reply: "220 hi" }, { expect: /^EHLO /, reply: "250 AUTH PLAIN" }, { expect: /^AUTH PLAIN/, reply: "535 5.7.8 Username and Password not accepted" }]);
    const e1 = await runSmtpSession(bad.t, { starttls: "off", user: "u", pass: "p", from: "a@b.c", rcpts: ["d@e.f"], data: "x" }).catch((e) => e as SmtpError);
    expect(e1).toBeInstanceOf(SmtpError);
    expect((e1 as SmtpError).code).toBe(535);
    expect((e1 as SmtpError).message).toMatch(/App Password/);
    const rcpt = fakeTransport([{ reply: "220 hi" }, { expect: /^EHLO /, reply: "250 ok" }, { expect: /^MAIL FROM/, reply: "250 ok" }, { expect: /^RCPT TO/, reply: "550 relay denied" }]);
    const e2 = await runSmtpSession(rcpt.t, { starttls: "off", from: "a@b.c", rcpts: ["d@e.f"], data: "x" }).catch((e) => e as SmtpError);
    expect((e2 as SmtpError).step).toBe("RCPT TO d@e.f");
    expect((e2 as SmtpError).message).toMatch(/relay denied/);
  });

  test("message exceeding advertised SIZE is refused before MAIL FROM", async () => {
    const f = fakeTransport([{ reply: "220 hi" }, { expect: /^EHLO /, reply: "250-x\r\n250 SIZE 10" }]);
    await expect(runSmtpSession(f.t, { starttls: "off", from: "a@b.c", rcpts: ["d@e.f"], data: "x".repeat(50) })).rejects.toThrow(/larger than the server's limit/);
  });
});
