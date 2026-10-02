// discord Channel — discord.js gateway for inbound (DMs + allowlisted channels),
// REST (fetch) for outbound. Pairing: DM the bot, or mention it in a channel.
import { Client, Events, GatewayIntentBits, Partials } from "discord.js";
import type { Channel, ChannelCapabilities, ConnectorContext, ConnectorStatus, InboundMessage } from "@jarvis/core";
import { maskId, secretOrSetting, splitText } from "../_util/comms-common";
import { DISCORD_MAX_LEN, DISCORD_TOKEN_KEY, discordDmChannel, discordRequirements, parseDiscordTarget, sendDiscordText } from "../comms/discord";
import { ChannelBase, errMsg } from "./_base";
import { getAllowlist, isAllowed, ownerRequirement, pairingReplyText, requestPairing } from "./pairing";

/** Plain-data view of a discord.js Message (fixtures are JSON). */
export interface DiscordMessageLike {
  id: string;
  content: string;
  channelId: string;
  guildId: string | null;
  author: { id: string; username: string; globalName?: string | null; bot?: boolean };
  attachments?: { name: string | null; contentType: string | null; url: string }[];
  /** User ids mentioned in the message. */
  mentionedUserIds?: string[];
  createdTimestamp?: number;
}

export function discordSenderId(m: DiscordMessageLike): string {
  return m.guildId ? `channel:${m.channelId}` : `user:${m.author.id}`;
}

/**
 * In a guild channel the allowlist entry is the room, so any member can talk to
 * JARVIS there — but only an author who is ALSO paired individually (`user:<id>`,
 * i.e. has DM-paired) may approve/deny pending approvals. DMs are always personal.
 */
export function discordCanApprove(allowlist: readonly string[], m: Pick<DiscordMessageLike, "guildId" | "author">): boolean {
  if (!m.guildId) return true;
  return allowlist.includes(`user:${m.author.id}`);
}

/** Message → InboundMessage. Null for bot authors or empty content. Strips the bot's own mention. */
export function normalizeDiscordMessage(m: DiscordMessageLike, botUserId?: string, channelId = "discord"): InboundMessage | null {
  if (!m || m.author?.bot) return null;
  let text = String(m.content ?? "");
  if (botUserId) text = text.replace(new RegExp(`<@!?${botUserId}>`, "g"), "").trim();
  text = text.trim();
  const attachments = (m.attachments ?? []).map((a) => ({ name: a.name ?? "attachment", mediaType: a.contentType ?? "application/octet-stream", url: a.url }));
  if (!text && !attachments.length) return null;
  if (!text) text = attachments.map((a) => `[${a.name}]`).join(" ");
  return {
    channel: channelId,
    senderId: discordSenderId(m),
    senderName: m.author.globalName ?? m.author.username,
    text,
    attachments: attachments.length ? attachments : undefined,
    threadKey: `channel:${m.channelId}`,
    raw: { messageId: m.id, authorId: m.author.id, guildId: m.guildId, channelId: m.channelId, at: m.createdTimestamp },
  };
}

export class DiscordChannel extends ChannelBase implements Channel {
  readonly name = "Discord";
  readonly capabilities: ChannelCapabilities = { markdown: "light", maxLength: DISCORD_MAX_LEN, images: true, inbound: true };
  readonly requirements = [...discordRequirements, ownerRequirement("discord", "Your own target (default recipient)", "user:<your user id>")];
  private client: Client | null = null;
  /** Set when the gateway login died after start(); surfaced via status() so the host can restart. */
  private dead: string | null = null;

  constructor() {
    super("discord");
  }

  status(ctx: ConnectorContext): ConnectorStatus {
    const token = secretOrSetting(ctx, DISCORD_TOKEN_KEY);
    if (!token) return { state: "needs_setup", detail: "Missing Discord bot token (secret `discord.botToken`) — Developer Portal → Bot → Reset Token; enable the Message Content intent.", missing: [DISCORD_TOKEN_KEY] };
    if (this.dead) return { state: "error", detail: `Discord gateway login failed: ${this.dead}` };
    const allow = getAllowlist(ctx, this.id);
    const live = this.client?.isReady() ? `connected as ${this.client.user?.tag ?? "bot"}` : this.client ? "connecting" : "not started";
    return { state: "ready", detail: `Token present; ${live}; ${allow.length} paired target(s)${allow.length ? "" : " — DM the bot or mention it to receive a pairing code"}.` };
  }

  async start(ctx: ConnectorContext, onInbound: (m: InboundMessage) => void): Promise<void> {
    this.ctx = ctx;
    this.onInbound = onInbound;
    const token = secretOrSetting(ctx, DISCORD_TOKEN_KEY);
    if (!token) {
      ctx.log("warn", "discord channel: no bot token; not starting");
      return;
    }
    if (this.client) return;
    try {
      const client = new Client({
        intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.DirectMessages, GatewayIntentBits.MessageContent],
        partials: [Partials.Channel, Partials.Message],
      });
      client.on(Events.ClientReady, (c) => ctx.log("info", `discord channel connected as ${c.user.tag}`));
      client.on(Events.Error, (e) => this.logError("gateway error", e));
      client.on(Events.Warn, (w) => ctx.log("warn", `discord: ${w}`));
      client.on(Events.MessageCreate, async (message) => {
        try {
          const like: DiscordMessageLike = {
            id: message.id,
            content: message.content,
            channelId: message.channelId,
            guildId: message.guildId ?? null,
            author: { id: message.author.id, username: message.author.username, globalName: message.author.globalName, bot: message.author.bot },
            attachments: [...message.attachments.values()].map((a) => ({ name: a.name, contentType: a.contentType, url: a.url })),
            mentionedUserIds: [...message.mentions.users.keys()],
            createdTimestamp: message.createdTimestamp,
          };
          const botId = client.user?.id;
          const inbound = normalizeDiscordMessage(like, botId, this.id);
          if (!inbound) return;
          if (isAllowed(ctx, this.id, inbound.senderId)) {
            inbound.canApprove = discordCanApprove(getAllowlist(ctx, this.id), like);
            this.dispatch(inbound);
            return;
          }
          const isDm = !like.guildId;
          const mentioned = !!botId && (like.mentionedUserIds ?? []).includes(botId);
          if (!isDm && !mentioned) return; // ignore chatter in unpaired channels
          const name = isDm ? inbound.senderName : `#${"name" in message.channel && typeof message.channel.name === "string" ? message.channel.name : like.channelId}${message.guild ? ` (${message.guild.name})` : ""}`;
          const req = requestPairing(ctx, this.id, inbound.senderId, { name });
          if (req.issued || mentioned) await message.reply(pairingReplyText(req.code));
        } catch (e) {
          this.logError("inbound handling failed", e);
        }
      });
      this.client = client;
      this.dead = null;
      client.login(token).catch((e) => {
        this.logError("login failed", e);
        if (this.client === client) this.dead = errMsg(e);
        if (/disallowed intents/i.test(errMsg(e))) ctx.log("error", "discord: enable the MESSAGE CONTENT intent in the Developer Portal → Bot → Privileged Gateway Intents");
        if (/invalid token|TokenInvalid/i.test(errMsg(e))) ctx.log("error", "discord: the bot token was rejected — reset it in the Developer Portal");
        this.client = null;
      });
    } catch (e) {
      this.logError("failed to start", e);
      this.client = null;
    }
  }

  async stop(): Promise<void> {
    const c = this.client;
    this.client = null;
    if (!c) return;
    try {
      await c.destroy();
    } catch (e) {
      this.logError("stop failed", e);
    }
  }

  async send(target: string | undefined, msg: Parameters<Channel["send"]>[1]): Promise<void> {
    const ctx = this.requireCtx();
    const token = secretOrSetting(ctx, DISCORD_TOKEN_KEY);
    if (!token) throw new Error("Discord bot token missing (secret `discord.botToken`).");
    const resolved = this.resolveTarget(target, msg);
    const t = parseDiscordTarget(resolved);
    const files = (msg.images ?? []).map((img, i) => ({ attachment: Buffer.from(img.dataBase64, "base64"), name: `image-${i + 1}.${img.mediaType.includes("png") ? "png" : img.mediaType.includes("gif") ? "gif" : "jpg"}` }));
    const chunks = splitText(msg.text, DISCORD_MAX_LEN);
    const client = this.client?.isReady() ? this.client : null;
    if (client) {
      const dest = t.kind === "user" ? await client.users.fetch(t.id) : await client.channels.fetch(t.id);
      if (!dest || !("send" in dest) || typeof dest.send !== "function") throw new Error(`Discord ${t.kind} ${t.id} is not messageable.`);
      for (let i = 0; i < Math.max(1, chunks.length); i++) {
        const payload: { content?: string; files?: typeof files } = {};
        if (chunks[i]) payload.content = chunks[i];
        if (i === Math.max(1, chunks.length) - 1 && files.length) payload.files = files;
        if (!payload.content && !payload.files) continue;
        await (dest as { send(p: typeof payload): Promise<unknown> }).send(payload);
      }
    } else {
      // Gateway not up (e.g. notify-only use): fall back to REST; images are dropped with a log line.
      const channelId = t.kind === "user" ? await discordDmChannel(token, t.id) : t.id;
      await sendDiscordText(token, channelId, msg.text);
      if (files.length) ctx.log("warn", "discord: images not sent (gateway offline, REST text-only fallback)");
    }
    ctx.log("debug", "discord sent", { target: `${t.kind}:${maskId(t.id)}`, parts: chunks.length, images: files.length });
  }
}
