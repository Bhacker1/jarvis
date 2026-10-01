// Minimal, dependency-free SMTP client + MIME builder for the email_smtp connector.
//
//   buildMimeMessage(msg)       — RFC 5322 message with CRLF line endings, RFC 2047 encoded
//                                 headers, base64 text/plain (or multipart/alternative with
//                                 html). Pure; unit-tested.
//   dotStuff(data)              — SMTP DATA transparency (lines starting with "." doubled).
//   parseSmtpReplies(buffer)    — splits a raw server buffer into complete replies.
//   runSmtpSession(transport)   — the EHLO/STARTTLS/AUTH/MAIL/RCPT/DATA/QUIT dialog over an
//                                 abstract SmtpTransport (so tests can script a fake server).
//   sendMail(opts)              — Bun.connect transport (implicit TLS on 465, STARTTLS otherwise).
//
// Never logs; passwords only ever go onto the wire.

export interface MailAddress {
  address: string;
  name?: string;
}

export interface MimeMessageInput {
  from: MailAddress | string;
  to: (MailAddress | string)[];
  cc?: (MailAddress | string)[];
  bcc?: (MailAddress | string)[];
  replyTo?: MailAddress | string;
  subject: string;
  text: string;
  html?: string;
  /** Defaults to now. */
  date?: Date;
  /** Defaults to a random id @ the sender's domain. */
  messageId?: string;
  /** Extra headers (already safe, single-line). */
  headers?: Record<string, string>;
}

const CRLF = "\r\n";

/** Parse "Name <addr>" / "addr" into a MailAddress; throws on an invalid address. */
export function parseAddress(input: MailAddress | string): MailAddress {
  if (typeof input !== "string") {
    if (!isEmail(input.address)) throw new Error(`Invalid email address: ${JSON.stringify(input.address)}`);
    return { address: input.address.trim(), name: input.name?.trim() || undefined };
  }
  const s = input.trim();
  const m = /^(?:"?([^"<]*)"?\s*)?<([^<>\s]+)>$/.exec(s);
  if (m) {
    const addr = m[2]!.trim();
    if (!isEmail(addr)) throw new Error(`Invalid email address: ${JSON.stringify(addr)}`);
    return { address: addr, name: m[1]?.trim() || undefined };
  }
  if (!isEmail(s)) throw new Error(`Invalid email address: ${JSON.stringify(input)}`);
  return { address: s };
}

export function isEmail(s: string): boolean {
  return typeof s === "string" && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(s.trim());
}

/** RFC 2047 encoded-word when the text is not printable ASCII; otherwise verbatim. */
export function encodeHeaderText(s: string): string {
  const v = String(s ?? "").replace(/[\r\n]+/g, " ");
  if (/^[\x20-\x7e]*$/.test(v)) return v;
  return `=?UTF-8?B?${Buffer.from(v, "utf8").toString("base64")}?=`;
}

/** Render an address for a header: `"Name" <addr>` (name encoded when needed). */
export function formatAddress(a: MailAddress): string {
  if (!a.name) return a.address;
  const name = /^[\x20-\x7e]*$/.test(a.name) ? `"${a.name.replace(/(["\\])/g, "\\$1")}"` : encodeHeaderText(a.name);
  return `${name} <${a.address}>`;
}

/** Base64 with 76-char lines and CRLF (RFC 2045 §6.8). */
export function base64Lines(input: string | Uint8Array): string {
  const b64 = (typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input)).toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join(CRLF);
}

/** Double leading dots so the body cannot terminate the DATA phase (RFC 5321 §4.5.2). */
export function dotStuff(data: string): string {
  return data.split(CRLF).map((l) => (l.startsWith(".") ? `.${l}` : l)).join(CRLF);
}

function randomToken(len = 24): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function normalizeNewlines(s: string): string {
  return String(s ?? "").replace(/\r\n|\r|\n/g, CRLF);
}

export interface BuiltMime {
  /** Full message including headers, CRLF-terminated lines. */
  raw: string;
  envelopeFrom: string;
  /** Every recipient (to + cc + bcc) for RCPT TO. */
  envelopeTo: string[];
  messageId: string;
}

/** Build the full RFC 5322 message. Bcc recipients are in the envelope but not the headers. */
export function buildMimeMessage(msg: MimeMessageInput): BuiltMime {
  const from = parseAddress(msg.from);
  const to = (msg.to ?? []).map(parseAddress);
  const cc = (msg.cc ?? []).map(parseAddress);
  const bcc = (msg.bcc ?? []).map(parseAddress);
  if (!to.length && !cc.length && !bcc.length) throw new Error("At least one recipient is required.");
  const domain = from.address.split("@")[1] || "localhost";
  const messageId = msg.messageId ?? `<${randomToken(12)}.${Date.now()}@${domain}>`;
  const date = (msg.date ?? new Date()).toUTCString().replace(/GMT$/, "+0000");

  const headers: [string, string][] = [
    ["From", formatAddress(from)],
    ["To", to.map(formatAddress).join(", ")],
  ];
  if (cc.length) headers.push(["Cc", cc.map(formatAddress).join(", ")]);
  if (msg.replyTo) headers.push(["Reply-To", formatAddress(parseAddress(msg.replyTo))]);
  headers.push(["Subject", encodeHeaderText(msg.subject ?? "")]);
  headers.push(["Date", date]);
  headers.push(["Message-ID", messageId]);
  headers.push(["MIME-Version", "1.0"]);
  headers.push(["X-Mailer", "JARVIS/0.2"]);
  for (const [k, v] of Object.entries(msg.headers ?? {})) {
    if (/^[A-Za-z0-9-]+$/.test(k) && !/[\r\n]/.test(v)) headers.push([k, v]);
  }

  const text = normalizeNewlines(msg.text ?? "");
  let body: string;
  if (msg.html && msg.html.trim()) {
    const boundary = `=_jarvis_${randomToken(10)}`;
    headers.push(["Content-Type", `multipart/alternative; boundary="${boundary}"`]);
    body = [
      `--${boundary}`,
      `Content-Type: text/plain; charset="utf-8"`,
      `Content-Transfer-Encoding: base64`,
      ``,
      base64Lines(text),
      `--${boundary}`,
      `Content-Type: text/html; charset="utf-8"`,
      `Content-Transfer-Encoding: base64`,
      ``,
      base64Lines(normalizeNewlines(msg.html)),
      `--${boundary}--`,
      ``,
    ].join(CRLF);
  } else {
    headers.push(["Content-Type", `text/plain; charset="utf-8"`]);
    headers.push(["Content-Transfer-Encoding", "base64"]);
    body = base64Lines(text) + CRLF;
  }
  const head = headers.filter(([, v]) => v !== "").map(([k, v]) => `${k}: ${v}`).join(CRLF);
  const raw = head + CRLF + CRLF + body;
  const envelopeTo = Array.from(new Set([...to, ...cc, ...bcc].map((a) => a.address.toLowerCase())));
  return { raw, envelopeFrom: from.address, envelopeTo, messageId };
}

// ---------------------------------------------------------------------------
// SMTP protocol
// ---------------------------------------------------------------------------
export interface SmtpReply {
  code: number;
  lines: string[];
  /** The joined text for messages. */
  text: string;
}

/**
 * Pull complete replies off a buffer. A reply is complete when a line of the
 * form `NNN<space>text` (or just `NNN`) ends it; `NNN-text` lines continue it.
 * Returns the replies found and the unconsumed remainder.
 */
export function parseSmtpReplies(buffer: string): { replies: SmtpReply[]; rest: string } {
  const replies: SmtpReply[] = [];
  let pos = 0; // start of the reply currently being assembled
  let cursor = 0; // scanning position
  let lines: string[] = [];
  let code = 0;
  while (cursor < buffer.length) {
    const nl = buffer.indexOf("\n", cursor);
    if (nl < 0) break; // partial line: wait for more data
    const line = buffer.slice(cursor, nl).replace(/\r$/, "");
    cursor = nl + 1;
    const m = /^(\d{3})([ -]?)(.*)$/.exec(line);
    if (!m) {
      // Not a reply line (blank/garbage). Only skip it when nothing is being assembled.
      if (!lines.length) pos = cursor;
      continue;
    }
    code = Number(m[1]);
    lines.push(m[3] ?? "");
    if (m[2] !== "-") {
      replies.push({ code, lines, text: lines.join(" ").trim() });
      lines = [];
      pos = cursor;
    }
  }
  return { replies, rest: buffer.slice(pos) };
}

/** What the dialog needs from the wire. */
export interface SmtpTransport {
  /** Send raw bytes (caller appends CRLF). */
  write(data: string): void;
  /** Resolve with the next complete reply; reject on close/timeout. */
  readReply(): Promise<SmtpReply>;
  /** Upgrade to TLS in place (STARTTLS). Rejects if unsupported. */
  startTls(): Promise<void>;
  close(): void;
}

export interface SmtpSessionOptions {
  /** EHLO name; defaults to "jarvis.local". */
  heloName?: string;
  /** Use STARTTLS when the server advertises it ("required" fails if it does not). */
  starttls: "off" | "opportunistic" | "required";
  user?: string;
  pass?: string;
  from: string;
  rcpts: string[];
  /** Full RFC 5322 message (CRLF). dotStuff is applied here. */
  data: string;
  /** Called with each command name as it is sent (for debug logs; never includes credentials). */
  onStep?(step: string): void;
}

export class SmtpError extends Error {
  constructor(
    public readonly step: string,
    public readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = "SmtpError";
  }
}

function explainCode(step: string, r: SmtpReply): string {
  const base = `${step}: server said ${r.code} ${r.text || "(no text)"}`;
  if (step === "AUTH" && (r.code === 535 || r.code === 534 || r.code === 530)) {
    return `${base}. Authentication failed — check smtp.user / smtp.pass. Gmail and Outlook require an App Password (not the account password) and 2-step verification.`;
  }
  if (step.startsWith("RCPT") && r.code >= 500) return `${base}. The server rejected a recipient (relay denied or address unknown).`;
  if (step === "MAIL FROM" && r.code >= 500) return `${base}. The server rejected the sender — smtp.from usually has to match the authenticated account.`;
  return base;
}

export interface SmtpSessionResult {
  /** Final 250 text after DATA (often contains a queue id). */
  accepted: string;
  tls: boolean;
  authMethod: "PLAIN" | "LOGIN" | "none";
}

function parseEhlo(reply: SmtpReply): { starttls: boolean; auth: Set<string>; size: number | null } {
  const auth = new Set<string>();
  let starttls = false;
  let size: number | null = null;
  for (const l of reply.lines.slice(1)) {
    const up = l.trim().toUpperCase();
    if (up === "STARTTLS") starttls = true;
    else if (up.startsWith("AUTH ") || up.startsWith("AUTH=")) up.slice(5).split(/\s+/).forEach((m) => m && auth.add(m));
    else if (up.startsWith("SIZE")) {
      const n = Number(up.slice(4).trim());
      size = Number.isFinite(n) && n > 0 ? n : null;
    }
  }
  return { starttls, auth, size };
}

/** Run the full SMTP dialog. Always tries to QUIT/close, even on failure. */
export async function runSmtpSession(t: SmtpTransport, o: SmtpSessionOptions): Promise<SmtpSessionResult> {
  const helo = o.heloName ?? "jarvis.local";
  const step = (name: string) => o.onStep?.(name);
  const send = async (name: string, line: string, ok: number[]): Promise<SmtpReply> => {
    step(name);
    t.write(line + CRLF);
    const r = await t.readReply();
    if (!ok.includes(r.code)) throw new SmtpError(name, r.code, explainCode(name, r));
    return r;
  };
  let tls = false;
  let authMethod: SmtpSessionResult["authMethod"] = "none";
  try {
    step("greeting");
    const greet = await t.readReply();
    if (greet.code !== 220) throw new SmtpError("greeting", greet.code, `The server did not greet us (${greet.code} ${greet.text}).`);

    let ehlo = parseEhlo(await send("EHLO", `EHLO ${helo}`, [250]));
    if (o.starttls !== "off") {
      if (ehlo.starttls) {
        await send("STARTTLS", "STARTTLS", [220]);
        step("tls-handshake");
        await t.startTls();
        tls = true;
        ehlo = parseEhlo(await send("EHLO", `EHLO ${helo}`, [250]));
      } else if (o.starttls === "required") {
        throw new SmtpError("STARTTLS", 0, "The server does not offer STARTTLS; refusing to send credentials in clear text. Use port 465 (implicit TLS) or set smtp.security to a mode the server supports.");
      }
    }

    if (o.user && o.pass) {
      const methods = ehlo.auth;
      if (methods.size === 0 || methods.has("PLAIN")) {
        authMethod = "PLAIN";
        const token = Buffer.from(`\u0000${o.user}\u0000${o.pass}`, "utf8").toString("base64");
        await send("AUTH", `AUTH PLAIN ${token}`, [235]);
      } else if (methods.has("LOGIN")) {
        authMethod = "LOGIN";
        await send("AUTH", "AUTH LOGIN", [334]);
        await send("AUTH", Buffer.from(o.user, "utf8").toString("base64"), [334]);
        await send("AUTH", Buffer.from(o.pass, "utf8").toString("base64"), [235]);
      } else {
        throw new SmtpError("AUTH", 0, `The server offers no supported AUTH mechanism (offers: ${[...methods].join(", ") || "none"}; we support PLAIN and LOGIN).`);
      }
    }

    if (ehlo.size && Buffer.byteLength(o.data, "utf8") > ehlo.size) {
      throw new SmtpError("SIZE", 0, `Message is larger than the server's limit (${ehlo.size} bytes).`);
    }
    await send("MAIL FROM", `MAIL FROM:<${o.from}>`, [250]);
    for (const r of o.rcpts) await send(`RCPT TO ${r}`, `RCPT TO:<${r}>`, [250, 251]);
    await send("DATA", "DATA", [354]);
    step("payload");
    let payload = dotStuff(o.data);
    if (!payload.endsWith(CRLF)) payload += CRLF;
    t.write(payload + "." + CRLF);
    const done = await t.readReply();
    if (done.code !== 250) throw new SmtpError("DATA", done.code, explainCode("DATA", done));
    try {
      step("QUIT");
      t.write("QUIT" + CRLF);
      await Promise.race([t.readReply().catch(() => undefined), new Promise((r) => setTimeout(r, 1500))]);
    } catch {
      /* ignore QUIT failures */
    }
    return { accepted: done.text, tls, authMethod };
  } finally {
    try {
      t.close();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// Bun transport
// ---------------------------------------------------------------------------
export type SmtpSecurity = "auto" | "tls" | "starttls" | "none";

export interface SendMailOptions {
  host: string;
  port: number;
  /** auto: implicit TLS on 465, STARTTLS (required) otherwise. none: plaintext (local relays only). */
  security?: SmtpSecurity;
  user?: string;
  pass?: string;
  heloName?: string;
  timeoutMs?: number;
  onStep?(step: string): void;
}

type BunSocket = Awaited<ReturnType<typeof Bun.connect>>;

/** SmtpTransport over Bun.connect, with implicit TLS or in-place STARTTLS upgrade. */
export class BunSmtpTransport implements SmtpTransport {
  private socket: BunSocket | null = null;
  private buffer = "";
  private replies: SmtpReply[] = [];
  private waiters: { resolve(r: SmtpReply): void; reject(e: Error): void }[] = [];
  private closed: Error | null = null;
  private tlsResolve: (() => void) | null = null;
  private tlsReject: ((e: Error) => void) | null = null;
  private readonly decoder = new TextDecoder();

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly implicitTls: boolean,
    private readonly timeoutMs: number,
  ) {}

  private readonly handlers = {
    data: (_s: unknown, chunk: Uint8Array) => {
      this.buffer += this.decoder.decode(chunk, { stream: true });
      const { replies, rest } = parseSmtpReplies(this.buffer);
      this.buffer = rest;
      for (const r of replies) {
        const w = this.waiters.shift();
        if (w) w.resolve(r);
        else this.replies.push(r);
      }
    },
    open: () => {
      /* greeting arrives via data */
    },
    handshake: (_s: unknown, success: boolean, err: Error | null) => {
      if (this.tlsResolve) {
        if (success) this.tlsResolve();
        else this.tlsReject?.(err ?? new Error("TLS handshake failed"));
        this.tlsResolve = null;
        this.tlsReject = null;
      }
    },
    close: (_s: unknown, err?: Error) => this.fail(err ?? new Error("connection closed by the server")),
    error: (_s: unknown, err: Error) => this.fail(err),
    end: () => this.fail(new Error("connection closed by the server")),
    connectError: (_s: unknown, err: Error) => this.fail(err),
    timeout: () => this.fail(new Error(`no response from ${this.host}:${this.port} within ${this.timeoutMs} ms`)),
  };

  private fail(err: Error) {
    if (this.closed) return;
    this.closed = err;
    for (const w of this.waiters.splice(0)) w.reject(err);
    this.tlsReject?.(err);
    this.tlsResolve = null;
    this.tlsReject = null;
  }

  async connect(): Promise<void> {
    try {
      this.socket = await Bun.connect({
        hostname: this.host,
        port: this.port,
        tls: this.implicitTls ? { serverName: this.host } : false,
        socket: this.handlers as never,
      });
      this.socket.timeout(Math.ceil(this.timeoutMs / 1000));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new SmtpError("connect", 0, `Could not connect to ${this.host}:${this.port}: ${msg}`);
    }
  }

  write(data: string): void {
    if (!this.socket || this.closed) throw this.closed ?? new Error("socket not connected");
    this.socket.write(data);
  }

  readReply(): Promise<SmtpReply> {
    const queued = this.replies.shift();
    if (queued) return Promise.resolve(queued);
    if (this.closed) return Promise.reject(this.closed);
    return new Promise<SmtpReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.findIndex((w) => w.resolve === wrapped.resolve);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new SmtpError("timeout", 0, `No reply from ${this.host}:${this.port} within ${this.timeoutMs} ms.`));
      }, this.timeoutMs);
      const wrapped = {
        resolve: (r: SmtpReply) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e: Error) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      this.waiters.push(wrapped);
    });
  }

  startTls(): Promise<void> {
    if (!this.socket) return Promise.reject(new Error("socket not connected"));
    return new Promise<void>((resolve, reject) => {
      this.tlsResolve = resolve;
      this.tlsReject = reject;
      try {
        const [, tls] = this.socket!.upgradeTLS({ tls: { serverName: this.host }, socket: this.handlers as never });
        this.socket = tls as BunSocket;
      } catch (e) {
        this.tlsResolve = null;
        this.tlsReject = null;
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  close(): void {
    try {
      this.socket?.end();
    } catch {
      /* ignore */
    }
    this.fail(new Error("closed"));
  }
}

/** Resolve the security mode for a host/port pair. */
export function resolveSecurity(port: number, security: SmtpSecurity = "auto"): { implicitTls: boolean; starttls: SmtpSessionOptions["starttls"] } {
  if (security === "tls") return { implicitTls: true, starttls: "off" };
  if (security === "starttls") return { implicitTls: false, starttls: "required" };
  if (security === "none") return { implicitTls: false, starttls: "opportunistic" };
  return port === 465 ? { implicitTls: true, starttls: "off" } : { implicitTls: false, starttls: "required" };
}

/** Connect and deliver one message. Throws SmtpError with an actionable message. */
export async function sendMail(opts: SendMailOptions, built: BuiltMime): Promise<SmtpSessionResult> {
  const { implicitTls, starttls } = resolveSecurity(opts.port, opts.security);
  const transport = new BunSmtpTransport(opts.host, opts.port, implicitTls, opts.timeoutMs ?? 30_000);
  await transport.connect();
  return runSmtpSession(transport, {
    heloName: opts.heloName,
    starttls,
    user: opts.user,
    pass: opts.pass,
    from: built.envelopeFrom,
    rcpts: built.envelopeTo,
    data: built.raw,
    onStep: opts.onStep,
  });
}
