// Which replies also go out as voice notes. Telegram-only: TelegramChannel.send()
// renders `voice: true` through ctx.synthesize (Kokoro → ogg/opus); every other
// channel ignores the flag. Policy = setting `telegram.voiceReplies`:
//   "off"    — never
//   "mirror" — when the user's message was itself a voice note (default)
//   "always" — every Telegram reply
import type { ConnectorContext, InboundMessage, OutboundMessage } from "@jarvis/core";
import { isSpokenInbound, telegramVoiceReplyMode } from "@jarvis/connectors";
import type { InboundHooks } from "../agent"; // type-only: the agent module stays lazily loaded
import { beginVoiceTurn, type VoiceTurnTrace } from "../voice/latency";

export const VOICE_REPLY_CHANNELS: ReadonlySet<string> = new Set(["telegram"]);

/** `voice` flag for the reply to `inbound` on `channelId` (undefined where voice replies do not apply). */
export function voiceReplyFlag(channelId: string, inbound: Pick<InboundMessage, "text" | "attachments">, getSetting: ConnectorContext["getSetting"]): boolean | undefined {
  if (!VOICE_REPLY_CHANNELS.has(channelId)) return undefined;
  const mode = telegramVoiceReplyMode({ getSetting });
  if (mode === "off") return false;
  if (mode === "always") return true;
  return isSpokenInbound(inbound);
}

export interface InboundReplyDeps {
  /** dispatchInbound: the agent's reply text ("" = nothing to send). Never throws. */
  dispatch: (msg: InboundMessage, hooks?: InboundHooks) => Promise<string>;
  /** sendToChannel bound to this channel and sender. */
  send: (out: OutboundMessage) => Promise<void>;
  getSetting: ConnectorContext["getSetting"];
  log: (level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Start the latency trace for a spoken inbound from the timings enrichTelegramVoice left in raw.voice. */
export function beginInboundVoiceTrace(channelId: string, msg: Pick<InboundMessage, "raw">): VoiceTurnTrace {
  let v: Record<string, unknown> = {};
  try {
    const raw = msg?.raw as { voice?: unknown } | undefined;
    if (raw && typeof raw === "object" && raw.voice && typeof raw.voice === "object") v = raw.voice as Record<string, unknown>;
  } catch {
    // junk raw: trace from now
  }
  const trace = beginVoiceTurn({
    // absent → beginVoiceTurn uses now (its own clock, so tests stay deterministic)
    ...(finite(v.receivedAt) ? { receivedAt: v.receivedAt } : {}),
    channel: channelId,
    ...(finite(v.durationSec) ? { audioSec: v.durationSec } : {}),
    ...(typeof v.cold === "boolean" ? { sttCold: v.cold } : {}),
  });
  // download/STT offsets are relative to the arrival time; without it there is nothing to anchor them to.
  if (!finite(v.receivedAt)) return trace;
  const receivedAt = v.receivedAt;
  if (finite(v.downloadMs)) {
    trace.mark("downloaded", receivedAt + v.downloadMs);
    if (finite(v.sttMs)) trace.mark("transcribed", receivedAt + v.downloadMs + v.sttMs);
  }
  // older/partial timings: `ms` is download + STT wall time
  if (!finite(v.sttMs) && finite(v.ms) && v.transcribed === true) trace.mark("transcribed", receivedAt + v.ms);
  return trace;
}

/** Run one inbound message through the agent and deliver the reply (never rejects). */
export async function handleInboundReply(channelId: string, msg: InboundMessage, deps: InboundReplyDeps): Promise<void> {
  const voice = voiceReplyFlag(channelId, msg, deps.getSetting);
  // Only a spoken reply to a voice note takes the fast voice turn; typed messages keep the normal path even with voiceReplies=always.
  const spoken = voice === true && isSpokenInbound(msg);
  if (!spoken) {
    const reply = await deps.dispatch(msg);
    if (!reply) return;
    try {
      // Telegram: answer a voice note with a voice note (setting telegram.voiceReplies); text is always sent.
      await deps.send({ text: reply, replyTo: msg, voice });
    } catch (e) {
      deps.log("error", `reply on ${channelId} failed`, { error: e });
    }
    return;
  }

  const trace = beginInboundVoiceTrace(channelId, msg);
  // Acknowledgements chain so the answer can wait for them; the agent fires and forgets.
  let acks: Promise<void> = Promise.resolve();
  const interim = (text: string): void => {
    if (!text) return;
    acks = acks
      .then(() =>
        deps.send({
          text,
          replyTo: msg,
          voice: true,
          interim: true,
          onVoiceProgress: (e) => {
            if (e.stage === "uploaded") trace.mark("ack_uploaded", e.at);
          },
        }),
      )
      .catch((e) => deps.log("warn", `acknowledgement on ${channelId} failed`, { error: e }));
  };

  let reply: string;
  try {
    reply = await deps.dispatch(msg, { spoken: true, interim, trace });
  } catch (e) {
    // dispatchInbound never throws; belt and braces so the trace still closes.
    deps.log("error", `handleInbound failed for ${channelId}`, { error: e });
    await acks;
    trace.finish("failed", e instanceof Error ? e.message : String(e));
    return;
  }
  // The acknowledgement always lands before the answer.
  await acks;
  if (!reply) {
    trace.finish("no_reply");
    return;
  }
  trace.set({ chars: reply.length });
  let notes = 0;
  const onVoiceProgress: OutboundMessage["onVoiceProgress"] = (e) => {
    if (e.stage === "synthesized") {
      if (e.index === 0) trace.mark("tts_first", e.at);
      return;
    }
    if (e.index === 0) trace.mark("upload_first", e.at);
    trace.mark("upload_last", e.at);
    notes++;
  };
  try {
    await deps.send({ text: reply, replyTo: msg, voice, onVoiceProgress });
    trace.set({ notes });
    trace.finish(notes > 0 ? "ok" : "text_fallback");
  } catch (e) {
    deps.log("error", `reply on ${channelId} failed`, { error: e });
    trace.finish("failed", e instanceof Error ? e.message : String(e));
  }
}
