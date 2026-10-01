// discord (comms client) — Discord REST v10 over fetch with the bot token. The
// discord Channel adds the gateway (discord.js) for inbound messages.
import { z } from "zod/v4";
import type { Connector, ConnectorRequirement, ToolContext } from "@jarvis/core";
import { apiRequest, credentialStatus, defineTool, errorResult, maskId, requireSecret, splitText, textResult, timedTest } from "../_util/comms-common";
import { getAllowlist } from "../channels/pairing";

export const DISCORD_TOKEN_KEY = "discord.botToken";
export const DISCORD_MAX_LEN = 2000;
const API = "https://discord.com/api/v10";
const TOKEN_HINT = "https://discord.com/developers/applications → New Application → Bot → Reset Token → paste into `discord.botToken`. Enable the MESSAGE CONTENT intent on the Bot page and invite the bot to your server (OAuth2 URL with bot scope + Send Messages).";

export const discordRequirements: ConnectorRequirement[] = [{ key: DISCORD_TOKEN_KEY, label: "Discord bot token", kind: "secret", help: TOKEN_HINT }];

type Rec = Record<string, unknown>;

export async function discordApi<T = Rec>(token: string, method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const r = await apiRequest<T>(API + path, { method, headers: { authorization: `Bot ${token}`, "content-type": "application/json" }, body: body ?? (method === "GET" ? undefined : {}), service: "Discord", signal });
  return r.json as T;
}

/** Open (or fetch) the DM channel with a user. */
export async function discordDmChannel(token: string, userId: string, signal?: AbortSignal): Promise<string> {
  const ch = await discordApi<{ id: string }>(token, "POST", "/users/@me/channels", { recipient_id: userId }, signal);
  return ch.id;
}

/** Parse "user:123" / "channel:123" / "123" (defaults to channel). */
export function parseDiscordTarget(target: string): { kind: "user" | "channel"; id: string } {
  const s = String(target ?? "").trim();
  const m = /^(user|channel|dm):(\d+)$/i.exec(s);
  if (m) return { kind: m[1]!.toLowerCase() === "channel" ? "channel" : "user", id: m[2]! };
  if (/^\d{5,}$/.test(s)) return { kind: "channel", id: s };
  throw new Error(`"${target}" is not a Discord target (use channel:<id>, user:<id> or a numeric channel id).`);
}

/** Send text to a channel (splitting at 2000). Returns message ids. */
export async function sendDiscordText(token: string, channelId: string, text: string, signal?: AbortSignal): Promise<string[]> {
  const ids: string[] = [];
  for (const chunk of splitText(text, DISCORD_MAX_LEN)) {
    const m = await discordApi<{ id: string }>(token, "POST", `/channels/${channelId}/messages`, { content: chunk, allowed_mentions: { parse: [] } }, signal);
    ids.push(m.id);
  }
  return ids;
}

export const discordConnector: Connector = {
  id: "discord",
  name: "Discord",
  category: "comms",
  description: "Send messages from the JARVIS Discord bot to paired channels or users.",
  icon: "message-square",
  requirements: discordRequirements,
  guidance: "Targets are channel:<id> or user:<id> and must be paired via the Discord channel (DM the bot or mention it in a channel, then confirm the code). Discord renders light markdown (bold, lists, code).",
  status: (ctx) => {
    const s = credentialStatus(ctx, discordRequirements, "Bot token present.");
    if (s.state !== "ready") return s;
    const allow = getAllowlist(ctx, "discord");
    return { state: "ready", detail: allow.length ? `Bot token present; ${allow.length} paired target(s).` : "Bot token present; nothing paired yet — DM the bot (or mention it) and confirm the code in Connectors → Channels." };
  },
  tools: () => [
    defineTool({
      name: "discord_send_message",
      description: "Send a message from the JARVIS bot to a paired Discord channel (channel:<id>) or user DM (user:<id>). Default: the first paired target. Light markdown OK; split at 2000 chars. Leaves the machine.",
      inputSchema: z.object({
        text: z.string().min(1).max(20_000),
        target: z.string().optional().describe("channel:<id>, user:<id> or numeric channel id — must be on the Discord allowlist."),
      }),
      risk: "send",
      async run(ctx, input) {
        const token = requireSecret(ctx, DISCORD_TOKEN_KEY, TOKEN_HINT);
        const allow = getAllowlist(ctx, "discord");
        const target = input.target ?? allow[0];
        if (!target) return errorResult("No Discord channel or user is paired yet. Ask the user to DM the bot (or mention it) and confirm the pairing code under Connectors → Channels.");
        const parsed = parseDiscordTarget(target);
        const key = `${parsed.kind}:${parsed.id}`;
        if (!allow.includes(key) && !allow.includes(parsed.id)) return errorResult(`${key.replace(parsed.id, maskId(parsed.id))} is not on the Discord allowlist.`);
        const channelId = parsed.kind === "user" ? await discordDmChannel(token, parsed.id, ctx.signal) : parsed.id;
        const ids = await sendDiscordText(token, channelId, input.text, ctx.signal);
        ctx.log("info", "discord_send_message", { target: `${parsed.kind}:${maskId(parsed.id)}`, parts: ids.length });
        return textResult(`Sent to Discord ${parsed.kind} ${maskId(parsed.id)} (${ids.length} message${ids.length === 1 ? "" : "s"}).`, "Discord message sent");
      },
    }),
    defineTool({
      name: "discord_get_me",
      description: "Return the bot user's identity (username, id) and the guilds it is in — confirms the token and the invite.",
      inputSchema: z.object({}),
      risk: "read",
      async run(ctx) {
        const token = requireSecret(ctx, DISCORD_TOKEN_KEY, TOKEN_HINT);
        const me = await discordApi<Rec>(token, "GET", "/users/@me", undefined, ctx.signal);
        const guilds = await discordApi<Rec[]>(token, "GET", "/users/@me/guilds", undefined, ctx.signal).catch(() => [] as Rec[]);
        return textResult(`Bot ${String(me.username)} (id ${String(me.id)}); in ${guilds.length} server(s): ${guilds.map((g) => String(g.name)).join(", ") || "none"}.`, String(me.username));
      },
    }),
  ],
  selfTest: (ctx) =>
    timedTest(async () => {
      const token = requireSecret(ctx, DISCORD_TOKEN_KEY, TOKEN_HINT);
      const me = await discordApi<Rec>(token, "GET", "/users/@me");
      return `Bot ${String(me.username)} reachable; ${getAllowlist(ctx, "discord").length} paired target(s).`;
    }),
};
