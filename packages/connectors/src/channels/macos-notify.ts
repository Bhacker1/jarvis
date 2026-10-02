// macos-notify Channel — local macOS notification (osascript `display notification`)
// plus optional speech when setting `voice.enabled` is true: the host's `ctx.speak`
// (Kokoro local neural TTS, queued) when present, else `say -v <voice>`.
import type { Channel, ChannelCapabilities, ConnectorContext, ConnectorStatus, InboundMessage } from "@jarvis/core";
import { plainify } from "../_util/comms-common";
import { runCmd, which } from "../_util/sys-exec";
import { asString, runOsa } from "../_util/sys-osa";
import { ChannelBase } from "./_base";

export const NOTIFY_TITLE = "JARVIS";
export const NOTIFY_MAX_LEN = 240;
export const SAY_MAX_CHARS = 600;
const IS_MAC = process.platform === "darwin";

/** Split notification text into title/subtitle/body the way Notification Center shows it. */
export function notificationParts(text: string, urgency?: "low" | "normal" | "high"): { title: string; subtitle: string; body: string } {
  const plain = plainify(text).replace(/\s+/g, " ").trim();
  const title = urgency === "high" ? `${NOTIFY_TITLE} — attention` : NOTIFY_TITLE;
  const body = plain.length > NOTIFY_MAX_LEN ? plain.slice(0, NOTIFY_MAX_LEN - 1) + "…" : plain;
  return { title, subtitle: "", body };
}

export function buildNotificationScript(p: { title: string; subtitle?: string; body: string; sound?: string }): string {
  const parts = [`display notification ${asString(p.body)} with title ${asString(p.title)}`];
  if (p.subtitle) parts.push(`subtitle ${asString(p.subtitle)}`);
  if (p.sound) parts.push(`sound name ${asString(p.sound)}`);
  return parts.join(" ");
}

/** Human label of the active voice for status lines. */
export function voiceLabel(ctx: ConnectorContext): string {
  const engine = ctx.getSetting<string>("voice.engine", "kokoro");
  if (engine !== "say" && ctx.speak) return `Kokoro ${ctx.getSetting<string>("voice.kokoroVoice", "bm_fable")}`;
  return ctx.getSetting<string>("voice.voice", "Daniel");
}

/** Text prepared for `say`: markdown stripped, URLs shortened, capped. */
export function speakableText(text: string): string {
  let s = plainify(text).replace(/https?:\/\/\S+/g, "a link").replace(/\s+/g, " ").trim();
  if (s.length > SAY_MAX_CHARS) s = s.slice(0, SAY_MAX_CHARS).replace(/\s\S*$/, "") + "…";
  return s;
}

export class MacosNotifyChannel extends ChannelBase implements Channel {
  readonly name = "macOS notification";
  readonly capabilities: ChannelCapabilities = { markdown: "none", maxLength: NOTIFY_MAX_LEN, images: false, inbound: false };
  readonly requirements = [];

  constructor() {
    super("macos-notify");
  }

  status(ctx: ConnectorContext): ConnectorStatus {
    if (!IS_MAC) return { state: "unavailable", detail: `macOS only (running on ${process.platform}).` };
    if (!which("osascript")) return { state: "unavailable", detail: "osascript not found." };
    const voice = ctx.getSetting<boolean>("voice.enabled", false);
    const voiceName = voiceLabel(ctx);
    return { state: "ready", detail: `Notifications ready${voice ? `; voice on (${voiceName})` : "; voice off (setting voice.enabled)"}.` };
  }

  start(ctx: ConnectorContext, onInbound: (m: InboundMessage) => void): void {
    this.ctx = ctx;
    this.onInbound = onInbound;
  }

  stop(): void {
    /* nothing running */
  }

  async send(_target: string | undefined, msg: Parameters<Channel["send"]>[1]): Promise<void> {
    const ctx = this.requireCtx();
    if (!IS_MAC) throw new Error("macOS notifications are only available on macOS.");
    const parts = notificationParts(msg.text, msg.urgency);
    const r = await runOsa(buildNotificationScript({ ...parts, sound: msg.urgency === "high" ? "Glass" : undefined }), { app: "Notification Center", timeoutMs: 10_000 });
    if (!r.ok) throw new Error(`Notification failed: ${r.error}`);
    if (!ctx.getSetting<boolean>("voice.enabled", false)) return;
    const text = speakableText(msg.text);
    if (!text) return;
    if (ctx.speak) {
      // Host-provided voice (Kokoro, serialised queue). Fire and forget: must not block delivery.
      ctx.speak(text).catch((e) => ctx.log("warn", "speak failed", { error: e instanceof Error ? e.message : String(e) }));
      return;
    }
    if (which("say")) {
      const voice = ctx.getSetting<string>("voice.voice", "Daniel");
      {
        // Fire and forget: speech can take a while and must not block the caller.
        runCmd(["say", "-v", voice, text], { timeoutMs: 120_000 }).then(
          (res) => {
            if (res.exitCode !== 0) ctx.log("warn", "say failed", { stderr: res.stderr.slice(0, 200) });
          },
          (e) => ctx.log("warn", "say could not start", { error: e instanceof Error ? e.message : String(e) }),
        );
      }
    }
  }
}
