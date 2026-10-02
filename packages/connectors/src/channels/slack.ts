// slack Channel — @slack/bolt in Socket Mode (app-level token) for inbound DMs and
// @-mentions; chat.postMessage (fetch) for outbound. Pairing by Slack user id.
import { App, LogLevel } from "@slack/bolt";
import type { Channel, ChannelCapabilities, ConnectorContext, ConnectorRequirement, ConnectorStatus, InboundMessage } from "@jarvis/core";
import { maskId, secretOrSetting } from "../_util/comms-common";
import { SLACK_APP_TOKEN_KEY, SLACK_BOT_TOKEN_KEY, SLACK_MAX_LEN, sendSlackImage, sendSlackText } from "../comms/slack";
import { ChannelBase, errMsg } from "./_base";
import { getAllowlist, isAllowed, ownerRequirement, pairingReplyText, requestPairing } from "./pairing";

export const slackChannelRequirements: ConnectorRequirement[] = [
  ownerRequirement("slack", "Your own Slack user id (default recipient)", "U0123ABCD"),
  { key: SLACK_BOT_TOKEN_KEY, label: "Slack bot token (xoxb-…)", kind: "secret", help: "OAuth & Permissions → Bot User OAuth Token. Scopes: chat:write, im:history, im:write, app_mentions:read, channels:history, users:read, files:write." },
  { key: SLACK_APP_TOKEN_KEY, label: "Slack app-level token (xapp-…)", kind: "secret", help: "Basic Information → App-Level Tokens → generate with connections:write; then enable Socket Mode and subscribe to message.im + app_mention events." },
];

/** Plain-data view of a Slack message/app_mention event. */
export interface SlackEventLike {
  type: string; // "message" | "app_mention"
  subtype?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  channel: string;
  channel_type?: string; // im | mpim | channel | group
  ts: string;
  thread_ts?: string;
  files?: { name?: string; title?: string; mimetype?: string; url_private?: string }[];
}

/** Event → InboundMessage. Null for bot/system messages, edits, joins, or non-DM plain messages. */
export function normalizeSlackEvent(ev: SlackEventLike, botUserId?: string, channelId = "slack"): InboundMessage | null {
  if (!ev || ev.bot_id || !ev.user) return null;
  if (ev.subtype && ev.subtype !== "file_share" && ev.subtype !== "thread_broadcast") return null;
  if (botUserId && ev.user === botUserId) return null;
  const isDm = ev.channel_type === "im";
  const isMention = ev.type === "app_mention";
  if (!isDm && !isMention) return null; // channel chatter without a mention is ignored
  let text = String(ev.text ?? "");
  if (botUserId) text = text.replace(new RegExp(`<@${botUserId}(\\|[^>]*)?>`, "g"), "");
  text = text.replace(/<@([A-Z0-9]+)(\|[^>]*)?>/g, "@$1").replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2 ($1)").replace(/<(https?:[^>]+)>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/[ \t]{2,}/g, " ").trim();
  const attachments = (ev.files ?? []).map((f) => ({ name: f.name ?? f.title ?? "file", mediaType: f.mimetype ?? "application/octet-stream", url: f.url_private }));
  if (!text && !attachments.length) return null;
  if (!text) text = attachments.map((a) => `[${a.name}]`).join(" ");
  return {
    channel: channelId,
    senderId: ev.user,
    text,
    attachments: attachments.length ? attachments : undefined,
    threadKey: `${ev.channel}|${ev.thread_ts ?? (isMention ? ev.ts : "")}`.replace(/\|$/, ""),
    raw: { ts: ev.ts, channel: ev.channel, channelType: ev.channel_type, mention: isMention },
  };
}

/** "C123|1700000000.000100" → {channel, threadTs}. A bare id has no thread. */
export function parseSlackThreadKey(key: string): { channel: string; threadTs?: string } {
  const [channel, threadTs] = String(key).split("|");
  return { channel: channel!, threadTs: threadTs || undefined };
}

/**
 * CommonMark (what the model writes for a markdown:"light" channel) → Slack mrkdwn:
 * `**bold**`→`*bold*`, `[label](url)`→`<url|label>`, headings → bold lines,
 * `- `/`* ` bullets → `• `, `~~x~~`→`~x~`. Code spans/blocks are left untouched.
 */
export function markdownToMrkdwn(text: string): string {
  const segments = String(text ?? "").split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  return segments
    .map((seg, i) => {
      if (i % 2 === 1) return seg; // code: verbatim
      return seg
        .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, "<$2|$1>")
        .replace(/\*\*([^*\n]+?)\*\*/g, "*$1*")
        .replace(/__([^_\n]+?)__/g, "*$1*")
        .replace(/~~([^~\n]+?)~~/g, "~$1~")
        .replace(/^(#{1,6})\s+(.+?)\s*#*$/gm, "*$2*")
        .replace(/^(\s*)[-*]\s+/gm, "$1• ");
    })
    .join("");
}

export class SlackChannel extends ChannelBase implements Channel {
  readonly name = "Slack";
  readonly capabilities: ChannelCapabilities = { markdown: "light", maxLength: SLACK_MAX_LEN, images: true, inbound: true };
  readonly requirements = slackChannelRequirements;
  private app: App | null = null;
  private botUserId: string | undefined;
  /** Set when socket mode died after start(); surfaced via status() so the host can restart. */
  private dead: string | null = null;

  constructor() {
    super("slack");
  }

  status(ctx: ConnectorContext): ConnectorStatus {
    const missing = [SLACK_BOT_TOKEN_KEY, SLACK_APP_TOKEN_KEY].filter((k) => !secretOrSetting(ctx, k));
    if (missing.length) return { state: "needs_setup", detail: `Missing ${missing.map((k) => `\`${k}\``).join(" and ")}. Socket Mode needs both the bot token (xoxb) and an app-level token (xapp) with connections:write.`, missing };
    if (this.dead) return { state: "error", detail: `Slack socket mode stopped: ${this.dead}` };
    const allow = getAllowlist(ctx, this.id);
    return { state: "ready", detail: `Tokens present; ${this.app ? "socket mode running" : "not started"}; ${allow.length} paired user(s)${allow.length ? "" : " — DM the app to receive a pairing code"}.` };
  }

  async start(ctx: ConnectorContext, onInbound: (m: InboundMessage) => void): Promise<void> {
    this.ctx = ctx;
    this.onInbound = onInbound;
    const token = secretOrSetting(ctx, SLACK_BOT_TOKEN_KEY);
    const appToken = secretOrSetting(ctx, SLACK_APP_TOKEN_KEY);
    if (!token || !appToken) {
      ctx.log("warn", "slack channel: bot and/or app token missing; not starting");
      return;
    }
    if (this.app) return;
    try {
      const app = new App({ token, appToken, socketMode: true, logLevel: LogLevel.ERROR });
      const handle = async (ev: SlackEventLike, say: (text: string) => Promise<unknown>) => {
        try {
          const inbound = normalizeSlackEvent(ev, this.botUserId, this.id);
          if (!inbound) return;
          if (isAllowed(ctx, this.id, inbound.senderId)) {
            this.dispatch(inbound);
            return;
          }
          const req = requestPairing(ctx, this.id, inbound.senderId, { name: await this.lookupName(app, inbound.senderId) });
          if (req.issued || ev.type === "app_mention") await say(pairingReplyText(req.code));
        } catch (e) {
          this.logError("inbound handling failed", e);
        }
      };
      app.event("message", async ({ event, say }) => handle(event as unknown as SlackEventLike, (t) => say({ text: t })));
      app.event("app_mention", async ({ event, say }) => handle({ ...(event as unknown as SlackEventLike), type: "app_mention" }, (t) => say({ text: t, thread_ts: (event as { thread_ts?: string; ts: string }).thread_ts ?? event.ts })));
      app.error(async (e) => this.logError("bolt error", e));
      this.app = app;
      this.dead = null;
      (async () => {
        try {
          const auth = (await app.client.auth.test({ token })) as { user_id?: string; user?: string; team?: string };
          this.botUserId = auth.user_id;
          await app.start();
          ctx.log("info", `slack channel connected as ${auth.user ?? "bot"} in ${auth.team ?? "workspace"}`);
        } catch (e) {
          this.logError("socket mode start failed", e);
          if (this.app === app) this.dead = errMsg(e);
          if (/invalid_auth|not_authed/i.test(errMsg(e))) ctx.log("error", "slack: token rejected — reinstall the app and paste fresh xoxb/xapp tokens");
          this.app = null;
        }
      })();
    } catch (e) {
      this.logError("failed to start", e);
      this.app = null;
    }
  }

  private async lookupName(app: App, userId: string): Promise<string | undefined> {
    try {
      const r = (await app.client.users.info({ user: userId })) as { user?: { real_name?: string; name?: string } };
      return r.user?.real_name ?? r.user?.name;
    } catch {
      return undefined;
    }
  }

  async stop(): Promise<void> {
    const app = this.app;
    this.app = null;
    if (!app) return;
    try {
      await app.stop();
    } catch (e) {
      this.logError("stop failed", e);
    }
  }

  async send(target: string | undefined, msg: Parameters<Channel["send"]>[1]): Promise<void> {
    const ctx = this.requireCtx();
    const token = secretOrSetting(ctx, SLACK_BOT_TOKEN_KEY);
    if (!token) throw new Error("Slack bot token missing (secret `slack.botToken`).");
    // Replies go back where the message came from (channel + thread); otherwise DM the user id.
    let channel: string;
    let threadTs: string | undefined;
    if (msg.replyTo?.channel === this.id && msg.replyTo.threadKey && (target === undefined || target === msg.replyTo.senderId || target === msg.replyTo.threadKey)) {
      this.resolveTarget(msg.replyTo.senderId, msg);
      ({ channel, threadTs } = parseSlackThreadKey(msg.replyTo.threadKey));
    } else {
      const t = this.resolveTarget(target, msg);
      ({ channel, threadTs } = parseSlackThreadKey(t));
    }
    const ts = await sendSlackText(token, channel, markdownToMrkdwn(msg.text), { threadTs });
    for (const img of msg.images ?? []) {
      try {
        await sendSlackImage(token, channel, img.dataBase64, img.mediaType, "image", threadTs ?? ts[0]);
      } catch (e) {
        this.logError("image upload failed", e);
      }
    }
    ctx.log("debug", "slack sent", { channel: maskId(channel), parts: ts.length, images: msg.images?.length ?? 0 });
  }
}
