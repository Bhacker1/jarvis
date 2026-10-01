// Comms client connectors (spec §10 "Comms"). The chat Channels in ../channels reuse these clients.
import type { Connector } from "@jarvis/core";
import { discordConnector } from "./discord";
import { emailSmtpConnector } from "./email-smtp";
import { slackConnector } from "./slack";
import { telegramConnector } from "./telegram";
import { twilioSmsConnector, whatsappConnector } from "./twilio";

export const commsConnectors: Connector[] = [telegramConnector, discordConnector, slackConnector, twilioSmsConnector, whatsappConnector, emailSmtpConnector];

export { telegramConnector, telegramApi, sendTelegramText, sendTelegramPhoto, telegramRequirements, TELEGRAM_TOKEN_KEY, TELEGRAM_MAX_LEN } from "./telegram";
export { discordConnector, discordApi, discordDmChannel, sendDiscordText, parseDiscordTarget, discordRequirements, DISCORD_TOKEN_KEY, DISCORD_MAX_LEN } from "./discord";
export { slackConnector, slackApi, slackApiGet, sendSlackText, sendSlackImage, explainSlackError, slackRequirements, SLACK_BOT_TOKEN_KEY, SLACK_APP_TOKEN_KEY, SLACK_USER_TOKEN_KEY, SLACK_MAX_LEN } from "./slack";
export { twilioSmsConnector, whatsappConnector, twilioSendMessage, twilioCreds, normalizePhone, whatsappFrom, twilioRequirements, whatsappRequirements, TWILIO_SANDBOX_WA } from "./twilio";
export { emailSmtpConnector, readSmtpConfig, smtpRequirements } from "./email-smtp";
