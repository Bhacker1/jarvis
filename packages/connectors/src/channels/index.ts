// Chat channels implemented in the connectors package (spec §9). The host-side
// channels (web, email via Gmail OAuth, push) live in apps/daemon.
import type { Channel } from "@jarvis/core";
import { DiscordChannel } from "./discord";
import { IMessageChannel } from "./imessage";
import { MacosNotifyChannel } from "./macos-notify";
import { SlackChannel } from "./slack";
import { SmsChannel } from "./sms";
import { TelegramChannel } from "./telegram";

/** Fresh channel instances: telegram, discord, slack, imessage, sms, macos-notify. */
export function createChannels(): Channel[] {
  return [new TelegramChannel(), new DiscordChannel(), new SlackChannel(), new IMessageChannel(), new SmsChannel(), new MacosNotifyChannel()];
}

export * from "./pairing";
export { TelegramChannel, normalizeTelegramMessage, telegramSenderName, telegramVoiceReplyMode, wantsTelegramVoice, isSpokenInbound, TELEGRAM_VOICE_REPLIES_KEY } from "./telegram";
export type { TelegramMessageLike, TelegramVoiceReplies } from "./telegram";
export { TELEGRAM_VOICE_ONLY_KEY, telegramVoiceOnly } from "./telegram";
export { DiscordChannel, normalizeDiscordMessage, discordSenderId } from "./discord";
export type { DiscordMessageLike } from "./discord";
export { SlackChannel, normalizeSlackEvent, parseSlackThreadKey, slackChannelRequirements } from "./slack";
export type { SlackEventLike } from "./slack";
export { IMessageChannel, buildIMessageSendScript, normalizeHandle, imessageRequirements, IMESSAGE_POLL_MS, IMESSAGE_LAST_ROWID_KEY } from "./imessage";
export { SmsChannel, SMS_MAX_LEN } from "./sms";
export { MacosNotifyChannel, notificationParts, buildNotificationScript, speakableText } from "./macos-notify";
