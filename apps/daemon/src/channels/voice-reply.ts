// Which replies also go out as voice notes. Telegram-only: TelegramChannel.send()
// renders `voice: true` through ctx.synthesize (Kokoro → ogg/opus); every other
// channel ignores the flag. Policy = setting `telegram.voiceReplies`:
//   "off"    — never
//   "mirror" — when the user's message was itself a voice note (default)
//   "always" — every Telegram reply
import type { ConnectorContext, InboundMessage } from "@jarvis/core";
import { isSpokenInbound, telegramVoiceReplyMode } from "@jarvis/connectors";

export const VOICE_REPLY_CHANNELS: ReadonlySet<string> = new Set(["telegram"]);

/** `voice` flag for the reply to `inbound` on `channelId` (undefined where voice replies do not apply). */
export function voiceReplyFlag(channelId: string, inbound: Pick<InboundMessage, "text" | "attachments">, getSetting: ConnectorContext["getSetting"]): boolean | undefined {
  if (!VOICE_REPLY_CHANNELS.has(channelId)) return undefined;
  const mode = telegramVoiceReplyMode({ getSetting });
  if (mode === "off") return false;
  if (mode === "always") return true;
  return isSpokenInbound(inbound);
}
