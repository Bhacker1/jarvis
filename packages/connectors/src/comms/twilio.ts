// twilio_sms + whatsapp (comms clients) — Twilio Messages API over fetch with
// basic auth (account SID + auth token). WhatsApp uses the Twilio sandbox (or an
// approved sender) with the `whatsapp:` address prefix.
import { z } from "zod/v4";
import type { Connector, ConnectorRequirement, ToolContext } from "@jarvis/core";
import { apiRequest, basicAuth, credentialStatus, defineTool, errorResult, maskId, requireSecret, secretOrSetting, textResult, timedTest } from "../_util/comms-common";

export const TWILIO_SID_KEY = "twilio.accountSid";
export const TWILIO_TOKEN_KEY = "twilio.authToken";
export const TWILIO_FROM_KEY = "twilio.from";
export const TWILIO_WA_FROM_KEY = "twilio.whatsappFrom";
export const TWILIO_SANDBOX_WA = "whatsapp:+14155238886";
const HINT = "Twilio Console → Account Info: copy Account SID into `twilio.accountSid` and Auth Token into `twilio.authToken`; `twilio.from` is your Twilio phone number in E.164 (+1…).";

export const twilioRequirements: ConnectorRequirement[] = [
  { key: TWILIO_SID_KEY, label: "Twilio Account SID", kind: "secret", help: HINT, placeholder: "AC…" },
  { key: TWILIO_TOKEN_KEY, label: "Twilio Auth Token", kind: "secret", help: HINT },
  { key: TWILIO_FROM_KEY, label: "Twilio sender number (E.164)", kind: "setting", help: "A Twilio number you own, e.g. +15551234567.", placeholder: "+15551234567" },
];
export const whatsappRequirements: ConnectorRequirement[] = [
  twilioRequirements[0]!,
  twilioRequirements[1]!,
  { key: TWILIO_WA_FROM_KEY, label: "WhatsApp sender", kind: "setting", optional: true, help: `Defaults to the Twilio sandbox ${TWILIO_SANDBOX_WA}. Recipients must first send the sandbox join code from WhatsApp (Console → Messaging → Try it out → Send a WhatsApp message).`, placeholder: TWILIO_SANDBOX_WA },
];

export interface TwilioCreds {
  sid: string;
  token: string;
}

export function twilioCreds(ctx: Pick<ToolContext, "getSecret" | "getSetting">): TwilioCreds {
  return { sid: requireSecret(ctx, TWILIO_SID_KEY, HINT), token: requireSecret(ctx, TWILIO_TOKEN_KEY, HINT) };
}

/** Normalise to E.164 (keeps an optional whatsapp: prefix). Throws when it is clearly not a number. */
export function normalizePhone(input: string): string {
  const s = String(input ?? "").trim();
  const wa = s.toLowerCase().startsWith("whatsapp:");
  let num = (wa ? s.slice(9) : s).replace(/[\s().-]/g, "");
  if (/^00\d+$/.test(num)) num = `+${num.slice(2)}`;
  if (/^\d{10}$/.test(num)) num = `+1${num}`; // bare US number
  if (/^1\d{10}$/.test(num)) num = `+${num}`;
  if (!/^\+\d{8,15}$/.test(num)) throw new Error(`"${input}" is not a valid phone number; use E.164 like +15551234567.`);
  return wa ? `whatsapp:${num}` : num;
}

export interface TwilioMessageResult {
  sid: string;
  status: string;
  to: string;
  segments: number;
}

/** POST /Messages.json. Never includes credentials in errors. */
export async function twilioSendMessage(creds: TwilioCreds, params: { to: string; from: string; body: string; mediaUrl?: string }, signal?: AbortSignal): Promise<TwilioMessageResult> {
  const form = new URLSearchParams({ To: params.to, From: params.from, Body: params.body });
  if (params.mediaUrl) form.set("MediaUrl", params.mediaUrl);
  const r = await apiRequest<Record<string, unknown>>(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(creds.sid)}/Messages.json`, {
    method: "POST",
    headers: basicAuth(creds.sid, creds.token),
    body: form,
    service: "Twilio",
    signal,
  });
  const j = r.json ?? {};
  return { sid: String(j.sid ?? ""), status: String(j.status ?? ""), to: String(j.to ?? params.to), segments: Number(j.num_segments ?? 1) };
}

export function whatsappFrom(ctx: Pick<ToolContext, "getSecret" | "getSetting">): string {
  const v = secretOrSetting(ctx, TWILIO_WA_FROM_KEY) ?? TWILIO_SANDBOX_WA;
  return v.toLowerCase().startsWith("whatsapp:") ? v : `whatsapp:${normalizePhone(v)}`;
}

export const twilioSmsConnector: Connector = {
  id: "twilio_sms",
  name: "Twilio SMS",
  category: "comms",
  description: "Send SMS text messages through Twilio from your Twilio number.",
  icon: "smartphone",
  requirements: twilioRequirements,
  guidance: "SMS costs money and reaches real phones: confirm recipient and text before sending. Keep under 1600 characters (Twilio splits into segments; each segment is billed).",
  status: (ctx) => credentialStatus(ctx, twilioRequirements, "Twilio credentials and sender number present."),
  tools: () => [
    defineTool({
      name: "send_sms",
      description: "Send an SMS via Twilio to a phone number (E.164). Returns the message SID and status. Billed per segment; leaves the machine.",
      inputSchema: z.object({
        to: z.string().min(7).describe("Recipient phone number, E.164 preferred (+15551234567)."),
        body: z.string().min(1).max(1600).describe("Message text (160 chars = 1 segment)."),
      }),
      risk: "send",
      async run(ctx, input) {
        const creds = twilioCreds(ctx);
        const from = normalizePhone(requireSecret(ctx, TWILIO_FROM_KEY, HINT));
        const to = normalizePhone(input.to);
        const r = await twilioSendMessage(creds, { to, from, body: input.body }, ctx.signal);
        ctx.log("info", "send_sms", { to: maskId(to), segments: r.segments, status: r.status });
        return textResult(`SMS to ${to} ${r.status} (sid ${r.sid}, ${r.segments} segment${r.segments === 1 ? "" : "s"}).`, `SMS → ${maskId(to)}`);
      },
    }),
  ],
  selfTest: (ctx) =>
    timedTest(async () => {
      const creds = twilioCreds(ctx);
      const r = await apiRequest<Record<string, unknown>>(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(creds.sid)}.json`, { headers: basicAuth(creds.sid, creds.token), service: "Twilio" });
      return `Twilio account "${String(r.json?.friendly_name ?? "")}" is ${String(r.json?.status ?? "?")}; sender ${secretOrSetting(ctx, TWILIO_FROM_KEY) ?? "(not set)"}.`;
    }),
};

export const whatsappConnector: Connector = {
  id: "whatsapp",
  name: "WhatsApp (Twilio)",
  category: "comms",
  description: "Send WhatsApp messages through the Twilio WhatsApp sandbox or an approved WhatsApp sender.",
  icon: "message-circle",
  requirements: whatsappRequirements,
  guidance: "With the sandbox, the recipient must have joined it (sent 'join <code>' to the sandbox number) within the last 72 hours, otherwise Twilio rejects the message (error 63015/63016). Business-initiated messages outside a 24h window need an approved template.",
  status: (ctx) => {
    const s = credentialStatus(ctx, whatsappRequirements, "Twilio credentials present.");
    if (s.state !== "ready") return s;
    const from = secretOrSetting(ctx, TWILIO_WA_FROM_KEY);
    return { state: "ready", detail: from ? `Twilio credentials present; WhatsApp sender ${from}.` : `Twilio credentials present; using the sandbox sender ${TWILIO_SANDBOX_WA} (recipients must join the sandbox first).` };
  },
  tools: () => [
    defineTool({
      name: "send_whatsapp",
      description: "Send a WhatsApp message via Twilio to a phone number (E.164). With the sandbox the recipient must have joined it first. Returns SID + status. Leaves the machine.",
      inputSchema: z.object({
        to: z.string().min(7).describe("Recipient phone number in E.164 (the whatsapp: prefix is added automatically)."),
        body: z.string().min(1).max(4096),
        mediaUrl: z.string().url().optional().describe("Optional public image/PDF URL to attach."),
      }),
      risk: "send",
      async run(ctx, input) {
        const creds = twilioCreds(ctx);
        const to = normalizePhone(input.to.toLowerCase().startsWith("whatsapp:") ? input.to : `whatsapp:${input.to}`);
        const from = whatsappFrom(ctx);
        try {
          const r = await twilioSendMessage(creds, { to, from, body: input.body, mediaUrl: input.mediaUrl }, ctx.signal);
          ctx.log("info", "send_whatsapp", { to: maskId(to), status: r.status });
          return textResult(`WhatsApp to ${to.slice(9)} ${r.status} (sid ${r.sid}).`, `WhatsApp → ${maskId(to)}`);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (/6301[56]|not currently opted in|sandbox/i.test(msg)) return errorResult(`${msg}\nThe recipient has not joined the Twilio WhatsApp sandbox (or the 72h session expired): they must send the sandbox join code to ${from.slice(9)} from WhatsApp first.`);
          throw e;
        }
      },
    }),
  ],
  selfTest: (ctx) => twilioSmsConnector.selfTest!(ctx),
};
