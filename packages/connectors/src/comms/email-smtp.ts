// email_smtp (comms client) — generic SMTP sending through any provider
// (Gmail app password, Fastmail, iCloud, Postmark, a local relay…) using the
// dependency-free client in _util/comms-smtp.
import { z } from "zod/v4";
import type { Connector, ConnectorRequirement, ToolContext } from "@jarvis/core";
import { credentialStatus, defineTool, errorResult, maskId, requireSecret, requireSetting, secretOrSetting, textResult, timedTest } from "../_util/comms-common";
import { buildMimeMessage, BunSmtpTransport, isEmail, resolveSecurity, sendMail, SmtpError, type SmtpSecurity } from "../_util/comms-smtp";

const HINT = "Gmail: smtp.gmail.com, port 587, user = your address, pass = an App Password (Google Account → Security → 2-Step Verification → App passwords). iCloud: smtp.mail.me.com:587 with an app-specific password. Fastmail: smtp.fastmail.com:465.";

export const smtpRequirements: ConnectorRequirement[] = [
  { key: "smtp.host", label: "SMTP host", kind: "setting", help: HINT, placeholder: "smtp.gmail.com" },
  { key: "smtp.port", label: "SMTP port", kind: "setting", help: "587 (STARTTLS) or 465 (implicit TLS).", placeholder: "587" },
  { key: "smtp.user", label: "SMTP username", kind: "secret", help: "Usually the full email address." },
  { key: "smtp.pass", label: "SMTP password / app password", kind: "secret", help: HINT },
  { key: "smtp.from", label: "From address", kind: "setting", help: "e.g. JARVIS <you@example.com>; most providers require it to match the authenticated account.", placeholder: "JARVIS <you@example.com>" },
  { key: "smtp.security", label: "Security mode", kind: "setting", optional: true, help: "auto (default: TLS on 465, STARTTLS otherwise), tls, starttls or none." },
];

export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
  security: SmtpSecurity;
}

export function readSmtpConfig(ctx: Pick<ToolContext, "getSecret" | "getSetting">): SmtpConfig {
  const host = requireSetting(ctx, "smtp.host", HINT);
  const portRaw = requireSetting(ctx, "smtp.port", HINT);
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`smtp.port must be a port number (got "${portRaw}").`);
  const user = requireSecret(ctx, "smtp.user", HINT);
  const pass = requireSecret(ctx, "smtp.pass", HINT);
  const from = requireSetting(ctx, "smtp.from", HINT);
  const sec = (secretOrSetting(ctx, "smtp.security") ?? "auto").toLowerCase();
  const security: SmtpSecurity = sec === "tls" || sec === "starttls" || sec === "none" ? sec : "auto";
  return { host, port, user, pass, from, security };
}

const Recipients = z.array(z.string().min(3)).min(1).max(50);

export const emailSmtpConnector: Connector = {
  id: "email_smtp",
  name: "Email (SMTP)",
  category: "comms",
  description: "Send email through any SMTP server (Gmail app password, iCloud, Fastmail, a relay) — the generic fallback when Gmail OAuth is not connected.",
  icon: "mail",
  requirements: smtpRequirements,
  guidance: "Email is irreversible and reaches real people: show recipient, subject and body before sending. Plain text is the default; pass html only when formatting matters (a text alternative is always included).",
  status: (ctx) => {
    const s = credentialStatus(ctx, smtpRequirements, "SMTP configured.");
    if (s.state !== "ready") return s;
    try {
      const c = readSmtpConfig(ctx);
      const { implicitTls, starttls } = resolveSecurity(c.port, c.security);
      return { state: "ready", detail: `${c.host}:${c.port} (${implicitTls ? "implicit TLS" : starttls === "required" ? "STARTTLS" : "plaintext/opportunistic TLS"}), from ${c.from}.` };
    } catch (e) {
      return { state: "needs_setup", detail: e instanceof Error ? e.message : String(e), missing: ["smtp.port"] };
    }
  },
  tools: () => [
    defineTool({
      name: "send_email",
      description: "Send an email via the configured SMTP account to one or more recipients, with subject, plain-text body and optional HTML alternative, cc, bcc and reply-to. Returns the server's acceptance (queue id). Leaves the machine.",
      inputSchema: z.object({
        to: Recipients.describe("Recipient addresses ('Name <a@b.c>' or 'a@b.c')."),
        subject: z.string().min(1).max(500),
        text: z.string().min(1).max(200_000).describe("Plain-text body."),
        html: z.string().max(500_000).optional().describe("Optional HTML body (text is kept as the alternative)."),
        cc: z.array(z.string()).max(50).optional(),
        bcc: z.array(z.string()).max(50).optional(),
        replyTo: z.string().optional(),
      }),
      risk: "send",
      async run(ctx, input) {
        const cfg = readSmtpConfig(ctx);
        for (const a of [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])]) {
          const addr = /<([^>]+)>/.exec(a)?.[1] ?? a;
          if (!isEmail(addr)) return errorResult(`"${a}" is not a valid email address.`);
        }
        const built = buildMimeMessage({ from: cfg.from, to: input.to, cc: input.cc, bcc: input.bcc, replyTo: input.replyTo, subject: input.subject, text: input.text, html: input.html });
        try {
          const r = await sendMail({ host: cfg.host, port: cfg.port, security: cfg.security, user: cfg.user, pass: cfg.pass, onStep: (s) => ctx.log("debug", `smtp ${s}`) }, built);
          ctx.log("info", "send_email", { to: built.envelopeTo.map(maskId), tls: r.tls, auth: r.authMethod });
          return textResult(`Email "${input.subject}" sent to ${built.envelopeTo.join(", ")} via ${cfg.host} (${r.tls ? "TLS" : "no TLS"}, ${r.authMethod}). Server: ${r.accepted || "accepted"}. Message-ID ${built.messageId}.`, `Email sent: ${input.subject}`);
        } catch (e) {
          if (e instanceof SmtpError) return errorResult(`Email not sent (${e.step}): ${e.message}`);
          throw e;
        }
      },
    }),
  ],
  selfTest: (ctx) =>
    timedTest(async () => {
      const cfg = readSmtpConfig(ctx);
      const { implicitTls, starttls } = resolveSecurity(cfg.port, cfg.security);
      const t = new BunSmtpTransport(cfg.host, cfg.port, implicitTls, 10_000);
      await t.connect();
      try {
        const greet = await t.readReply();
        if (greet.code !== 220) throw new Error(`Unexpected greeting ${greet.code} ${greet.text}`);
        t.write("EHLO jarvis.local\r\n");
        const ehlo = await t.readReply();
        const caps = ehlo.lines.slice(1).map((l) => l.split(" ")[0]).filter(Boolean);
        const hasStartTls = caps.some((c) => c!.toUpperCase() === "STARTTLS");
        if (!implicitTls && starttls === "required" && !hasStartTls) throw new Error(`${cfg.host}:${cfg.port} does not advertise STARTTLS; use port 465 or set smtp.security.`);
        t.write("QUIT\r\n");
        return `${cfg.host}:${cfg.port} answered "${greet.text.slice(0, 60)}"; capabilities: ${caps.join(", ") || "none"}. (Credentials are only verified by sending.)`;
      } finally {
        t.close();
      }
    }),
};

