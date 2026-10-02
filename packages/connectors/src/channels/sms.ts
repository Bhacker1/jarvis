// sms Channel — Twilio send-only (inbound would need a public webhook; not supported).
import type { Channel, ChannelCapabilities, ConnectorContext, ConnectorStatus, InboundMessage } from "@jarvis/core";
import { credentialStatus, maskId, plainify, requireSecret, splitText } from "../_util/comms-common";
import { normalizePhone, TWILIO_FROM_KEY, twilioCreds, twilioRequirements, twilioSendMessage } from "../comms/twilio";
import { ChannelBase } from "./_base";
import { getAllowlist, ownerRequirement } from "./pairing";

export const SMS_MAX_LEN = 1500;

export class SmsChannel extends ChannelBase implements Channel {
  readonly name = "SMS (Twilio)";
  readonly capabilities: ChannelCapabilities = { markdown: "none", maxLength: SMS_MAX_LEN, images: false, inbound: false };
  readonly requirements = [...twilioRequirements, ownerRequirement("sms", "Your mobile number (default recipient)", "+15551234567")];

  constructor() {
    super("sms");
  }

  status(ctx: ConnectorContext): ConnectorStatus {
    const s = credentialStatus(ctx, twilioRequirements, "Twilio configured.");
    if (s.state !== "ready") return s;
    const allow = getAllowlist(ctx, this.id);
    return { state: "ready", detail: `Twilio configured; send-only (no inbound webhook); ${allow.length} recipient number(s)${allow.length ? "" : " — add your mobile number under Connectors → Channels → SMS"}.` };
  }

  start(ctx: ConnectorContext, onInbound: (m: InboundMessage) => void): void {
    this.ctx = ctx;
    this.onInbound = onInbound; // never called: inbound unsupported
  }

  stop(): void {
    /* nothing running */
  }

  async send(target: string | undefined, msg: Parameters<Channel["send"]>[1]): Promise<void> {
    const ctx = this.requireCtx();
    const creds = twilioCreds(ctx);
    const from = normalizePhone(requireSecret(ctx, TWILIO_FROM_KEY, "Set `twilio.from` to your Twilio number."));
    const to = normalizePhone(this.resolveTarget(target, msg));
    const text = plainify(msg.text);
    const chunks = splitText(text, SMS_MAX_LEN).slice(0, 3); // cap cost: at most 3 messages
    for (const body of chunks) await twilioSendMessage(creds, { to, from, body });
    ctx.log("debug", "sms sent", { to: maskId(to), parts: chunks.length });
  }
}
