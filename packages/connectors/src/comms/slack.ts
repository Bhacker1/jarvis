// slack (comms client) — Slack Web API over fetch with the bot token
// (`slack.botToken`, xoxb-…). Search needs a user token (`slack.userToken`,
// xoxp-…, optional) because search.messages is not available to bots.
import { z } from "zod/v4";
import type { Connector, ConnectorRequirement, ToolContext } from "@jarvis/core";
import { apiRequest, bearer, credentialStatus, defineTool, errorResult, maskId, requireSecret, secretOrSetting, splitText, textResult, timedTest } from "../_util/comms-common";
import { getAllowlist } from "../channels/pairing";

export const SLACK_BOT_TOKEN_KEY = "slack.botToken";
export const SLACK_APP_TOKEN_KEY = "slack.appToken";
export const SLACK_USER_TOKEN_KEY = "slack.userToken";
export const SLACK_MAX_LEN = 4000;
const API = "https://slack.com/api";
const BOT_HINT = "https://api.slack.com/apps → Create App → OAuth & Permissions: add scopes chat:write, channels:read, im:history, im:write, app_mentions:read, users:read → Install to workspace → copy the Bot User OAuth Token (xoxb-…) into `slack.botToken`.";

export const slackRequirements: ConnectorRequirement[] = [
  { key: SLACK_BOT_TOKEN_KEY, label: "Slack bot token (xoxb-…)", kind: "secret", help: BOT_HINT },
  { key: SLACK_USER_TOKEN_KEY, label: "Slack user token (xoxp-…) for search", kind: "secret", optional: true, help: "Only needed for slack_search_messages: add the search:read user scope and copy the User OAuth Token." },
  { key: SLACK_APP_TOKEN_KEY, label: "Slack app-level token (xapp-…)", kind: "secret", optional: true, help: "Only needed by the Slack *channel* (Socket Mode inbound): Basic Information → App-Level Tokens → generate with connections:write." },
];

type Rec = Record<string, unknown>;

/** Call a Web API method (JSON body). Throws on ok:false with Slack's error code explained. */
export async function slackApi<T = Rec>(token: string, method: string, body?: Rec, signal?: AbortSignal): Promise<T> {
  const r = await apiRequest<Rec>(`${API}/${method}`, { method: "POST", headers: bearer(token, { "content-type": "application/json; charset=utf-8" }), body: body ?? {}, service: "Slack", signal });
  const j = r.json ?? {};
  if (!j.ok) throw new Error(`Slack ${method}: ${explainSlackError(String(j.error ?? "unknown_error"))}`);
  return j as T;
}

/** GET-style methods (conversations.list etc.) take query params. */
export async function slackApiGet<T = Rec>(token: string, method: string, query: Record<string, string | number | boolean | undefined> = {}, signal?: AbortSignal): Promise<T> {
  const r = await apiRequest<Rec>(`${API}/${method}`, { method: "GET", headers: bearer(token), query, service: "Slack", signal });
  const j = r.json ?? {};
  if (!j.ok) throw new Error(`Slack ${method}: ${explainSlackError(String(j.error ?? "unknown_error"))}`);
  return j as T;
}

export function explainSlackError(code: string): string {
  const map: Record<string, string> = {
    invalid_auth: "invalid_auth — the token is wrong or revoked",
    not_authed: "not_authed — no token was accepted",
    account_inactive: "account_inactive — the token's user/bot was deactivated",
    missing_scope: "missing_scope — add the required OAuth scope and reinstall the app",
    not_in_channel: "not_in_channel — invite the bot to that channel first (/invite @JARVIS)",
    channel_not_found: "channel_not_found — wrong channel id, or the bot cannot see it",
    not_allowed_token_type: "not_allowed_token_type — this method needs a user token (xoxp), not the bot token",
    ratelimited: "ratelimited — slow down and retry",
  };
  return map[code] ?? code;
}

/** Post plain/mrkdwn text, splitting at SLACK_MAX_LEN. Returns message timestamps. */
export async function sendSlackText(token: string, channel: string, text: string, opts: { threadTs?: string; signal?: AbortSignal } = {}): Promise<string[]> {
  const out: string[] = [];
  for (const chunk of splitText(text, SLACK_MAX_LEN)) {
    const body: Rec = { channel, text: chunk, unfurl_links: false, unfurl_media: false };
    if (opts.threadTs) body.thread_ts = opts.threadTs;
    const r = await slackApi<{ ts: string }>(token, "chat.postMessage", body, opts.signal);
    out.push(r.ts);
  }
  return out;
}

/** Upload an image to a channel (files.uploadV2 flow: getUploadURLExternal → PUT → completeUploadExternal). */
export async function sendSlackImage(token: string, channel: string, dataBase64: string, mediaType: string, title = "image", threadTs?: string, signal?: AbortSignal): Promise<void> {
  const bytes = Buffer.from(dataBase64, "base64");
  const ext = mediaType.includes("png") ? "png" : mediaType.includes("gif") ? "gif" : mediaType.includes("webp") ? "webp" : "jpg";
  const filename = `${title.replace(/[^\w.-]+/g, "_").slice(0, 40) || "image"}.${ext}`;
  const u = await slackApiGet<{ upload_url: string; file_id: string }>(token, "files.getUploadURLExternal", { filename, length: bytes.byteLength }, signal);
  const put = await fetch(u.upload_url, { method: "POST", body: bytes, signal });
  if (!put.ok) throw new Error(`Slack upload failed: HTTP ${put.status}`);
  const complete: Rec = { files: [{ id: u.file_id, title }], channel_id: channel };
  if (threadTs) complete.thread_ts = threadTs;
  await slackApi(token, "files.completeUploadExternal", complete, signal);
}

export const slackConnector: Connector = {
  id: "slack",
  name: "Slack",
  category: "comms",
  description: "Post Slack messages as the JARVIS app, list channels and (with a user token) search messages.",
  icon: "hash",
  requirements: slackRequirements,
  guidance: "Channel targets are ids (C…/D…/G…) or user ids (U…, which opens a DM); names are resolved by slack_list_channels. Slack mrkdwn: *bold*, _italic_, `code`, bullets with •. The bot must be invited to a channel before posting there.",
  status: (ctx) => {
    const s = credentialStatus(ctx, slackRequirements, "Bot token present.");
    if (s.state !== "ready") return s;
    const search = secretOrSetting(ctx, SLACK_USER_TOKEN_KEY) ? "search enabled" : "search disabled (no slack.userToken)";
    const allow = getAllowlist(ctx, "slack");
    return { state: "ready", detail: `Bot token present; ${search}; ${allow.length} paired user(s)/channel(s).` };
  },
  tools: () => [
    defineTool({
      name: "slack_post_message",
      description: "Post a message to a Slack channel id or user id (DM) as the JARVIS app, optionally in a thread. Light mrkdwn; split at 4000 chars. Leaves the machine.",
      inputSchema: z.object({
        channel: z.string().min(1).describe("Channel id (C…/G…/D…), user id (U… — opens a DM) or #channel-name."),
        text: z.string().min(1).max(40_000).describe("Message text (Slack mrkdwn)."),
        threadTs: z.string().optional().describe("Reply in this thread (parent message ts)."),
      }),
      risk: "send",
      async run(ctx, input) {
        const token = requireSecret(ctx, SLACK_BOT_TOKEN_KEY, BOT_HINT);
        let channel = input.channel.trim();
        if (channel.startsWith("#")) {
          const name = channel.slice(1).toLowerCase();
          const list = await slackApiGet<{ channels: Rec[] }>(token, "conversations.list", { types: "public_channel,private_channel", limit: 1000, exclude_archived: true }, ctx.signal);
          const hit = list.channels.find((c) => String(c.name).toLowerCase() === name);
          if (!hit) return errorResult(`No Slack channel named ${channel} is visible to the bot.`);
          channel = String(hit.id);
        }
        const ts = await sendSlackText(token, channel, input.text, { threadTs: input.threadTs, signal: ctx.signal });
        ctx.log("info", "slack_post_message", { channel: maskId(channel), parts: ts.length });
        return textResult(`Posted to Slack ${channel} (${ts.length} message${ts.length === 1 ? "" : "s"}; ts ${ts[0]}).`, "Slack message posted");
      },
    }),
    defineTool({
      name: "slack_list_channels",
      description: "List Slack channels the bot can see (public and private it is a member of) with id, name, member count and topic.",
      inputSchema: z.object({
        includePrivate: z.boolean().default(true),
        limit: z.number().int().min(1).max(500).default(100),
      }),
      risk: "read",
      async run(ctx, input) {
        const token = requireSecret(ctx, SLACK_BOT_TOKEN_KEY, BOT_HINT);
        const r = await slackApiGet<{ channels: Rec[] }>(token, "conversations.list", { types: input.includePrivate ? "public_channel,private_channel" : "public_channel", limit: input.limit, exclude_archived: true }, ctx.signal);
        const lines = r.channels.map((c) => `• #${String(c.name)} (${String(c.id)})${c.is_member ? "" : " [not a member]"}${c.num_members !== undefined ? ` — ${String(c.num_members)} members` : ""}${(c.topic as Rec | undefined)?.value ? ` — ${String((c.topic as Rec).value).slice(0, 80)}` : ""}`);
        return textResult(lines.join("\n") || "No channels visible.", `${r.channels.length} Slack channels`);
      },
    }),
    defineTool({
      name: "slack_search_messages",
      description: "Search Slack messages with Slack's search syntax (e.g. 'from:@tony in:#ops after:2026-09-01 budget'). Needs the optional user token `slack.userToken` with search:read.",
      inputSchema: z.object({
        query: z.string().min(1).max(500),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      risk: "read",
      async run(ctx, input) {
        const user = secretOrSetting(ctx, SLACK_USER_TOKEN_KEY);
        if (!user) return errorResult("Slack search needs a user token: add the search:read user scope to the app, reinstall, and paste the User OAuth Token (xoxp-…) into `slack.userToken`.");
        const r = await slackApiGet<{ messages: { matches: Rec[]; total: number } }>(user, "search.messages", { query: input.query, count: input.limit, sort: "timestamp", sort_dir: "desc" }, ctx.signal);
        const m = r.messages.matches;
        const lines = m.map((x) => {
          const ch = (x.channel as Rec | undefined)?.name ?? (x.channel as Rec | undefined)?.id ?? "?";
          const ts = Number(String(x.ts ?? "0").split(".")[0]) * 1000;
          return `[${new Date(ts).toISOString().slice(0, 16).replace("T", " ")}] #${String(ch)} ${String(x.username ?? x.user ?? "?")}: ${String(x.text ?? "").replace(/\s+/g, " ").slice(0, 300)}${x.permalink ? `\n   ${String(x.permalink)}` : ""}`;
        });
        return textResult(lines.join("\n") || `No Slack messages match "${input.query}".`, `${m.length} of ${r.messages.total} Slack matches`);
      },
    }),
  ],
  selfTest: (ctx) =>
    timedTest(async () => {
      const token = requireSecret(ctx, SLACK_BOT_TOKEN_KEY, BOT_HINT);
      const r = await slackApi<{ user: string; team: string; bot_id?: string }>(token, "auth.test");
      return `Bot ${r.user} authenticated in workspace ${r.team}.`;
    }),
};
