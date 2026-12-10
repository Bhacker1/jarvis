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
export { TELEGRAM_VOICE_ONLY_KEY, telegramVoiceOnly, TELEGRAM_VOICE_CHUNKING_KEY, telegramVoiceChunking } from "./telegram";
export { DiscordChannel, normalizeDiscordMessage, discordSenderId } from "./discord";
export type { DiscordMessageLike } from "./discord";
export { SlackChannel, normalizeSlackEvent, parseSlackThreadKey, slackChannelRequirements } from "./slack";
export type { SlackEventLike } from "./slack";
export { IMessageChannel, imessageRequirements, memorySeenStore, IMESSAGE_POLL_MS, IMESSAGE_LAST_ROWID_KEY, IMESSAGE_INBOUND_KEY, IMESSAGE_POLL_BATCH, IMESSAGE_HOOK_MAX_ATTEMPTS } from "./imessage";
export type { IMessageChannelOptions, IMessageRawInboundHook, IMessageSeenStore, IMessageSendFn } from "./imessage";
// iMessage transport (shared by the channel, the send_imessage tool and the daemon).
export { normalizeHandle, tryNormalizeHandle, isShortCode, handleKey, handleKind, sameHandle, isChatGuid } from "../_util/imessage-handle";
export type { HandleKind } from "../_util/imessage-handle";
export { sendIMessage, confirmSent, buildIMessageSendScript, buildSentRowsSql, MESSAGES_RUNNING_SCRIPT } from "../_util/imessage-send";
export type { SendIMessageOptions, SendIMessageResult, IMessageService, IMessageServicePref, IMessageSendStatus, OsaRunner, ConfirmResult } from "../_util/imessage-send";
export { readThread, findThreadChats, isGroupStyle } from "../_util/imessage-thread";
export type { ThreadMessage, ReadThreadOptions } from "../_util/imessage-thread";
export { snapshotReader, inboundKind, CHAT_STYLE_GROUP, CHAT_DB_PATH } from "../_util/comms-chatdb";
export type { ChatDbReader, IMessageRaw, InboundKind } from "../_util/comms-chatdb";
export { SmsChannel, SMS_MAX_LEN } from "./sms";
export { MacosNotifyChannel, notificationParts, buildNotificationScript, speakableText } from "./macos-notify";
