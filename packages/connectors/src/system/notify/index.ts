// notify connector — macOS Notification Center banner (+ optional speech: the host's
// ctx.speak — Kokoro local neural TTS — when present, else macOS `say`).
// Tool is `macos_notify` (not `notify`, which is the Pulse engine's routing tool).
import { z } from "zod/v4";
import type { Connector, ToolContext } from "@jarvis/core";
import { runCmd, which } from "../../_util/sys-exec";
import { asString, runOsa } from "../../_util/sys-osa";
import { defineTool, errorResult, textResult } from "../../_util/sys-result";
import { macStatus } from "../../_util/sys-apple";

const NotifyInput = z.object({
  title: z.string().min(1).max(100).describe("Bold first line of the banner (keep short)."),
  text: z.string().min(1).max(500).describe("Body of the notification (one or two short sentences)."),
  subtitle: z.string().max(100).optional().describe("Optional second line under the title."),
  sound: z.boolean().default(false).describe("Play the default notification sound."),
  speak: z.boolean().default(false).describe("Also read `text` aloud with the configured voice (Kokoro bm_fable by default; settings voice.*)."),
});

const SpeakInput = z.object({
  text: z.string().min(1).max(2000).describe("What to say aloud."),
  voice: z.string().optional().describe("Voice override: a Kokoro voice id (bm_fable, bm_george, bf_emma, ...) or, for the `say` engine, a macOS voice name such as 'Daniel'. Default from settings."),
  rate: z.number().int().min(90).max(400).optional().describe("Words per minute (default ~175). With Kokoro this maps to speed 0.5–1.5."),
});

const KOKORO_ID = /^[ab][fm]_[a-z]+$/;

/** Speak through the host voice (Kokoro) when the host provides it; returns null when it does not. */
async function hostSpeak(ctx: ToolContext, text: string, voice?: string, rate?: number): Promise<{ ok: boolean; detail: string } | null> {
  if (!ctx.speak || ctx.getSetting<string>("voice.engine", "kokoro") === "say") return null;
  const opts: { voice?: string; speed?: number } = {};
  if (voice && KOKORO_ID.test(voice)) opts.voice = voice;
  if (rate) opts.speed = Math.min(1.5, Math.max(0.5, rate / 175));
  const label = opts.voice ?? ctx.getSetting<string>("voice.kokoroVoice", "bm_fable");
  try {
    await ctx.speak(text, opts);
    return { ok: true, detail: `Kokoro voice ${label}` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

async function speak(text: string, voice: string, rate?: number): Promise<{ ok: boolean; error?: string }> {
  const argv = ["say", "-v", voice];
  if (rate) argv.push("-r", String(rate));
  argv.push(text);
  const r = await runCmd(argv, { timeoutMs: 120_000 });
  if (r.exitCode !== 0) {
    // Unknown voice → retry with the system default voice.
    if (/voice/i.test(r.stderr)) {
      const r2 = await runCmd(["say", text], { timeoutMs: 120_000 });
      return r2.exitCode === 0 ? { ok: true, error: `voice "${voice}" not installed; used the default voice` } : { ok: false, error: r2.stderr.trim() };
    }
    return { ok: false, error: r.stderr.trim() || `exit ${r.exitCode}` };
  }
  return { ok: true };
}

export const notifyConnector: Connector = {
  id: "notify",
  name: "Mac Notifications",
  category: "system",
  description: "Show a macOS notification banner and/or speak text aloud (Kokoro local neural voice, bm_fable by default; macOS `say` fallback).",
  icon: "bell",
  requirements: [
    { key: "voice.kokoroVoice", label: "Kokoro voice", kind: "setting", optional: true, help: "Local neural voice id (default bm_fable, British male). British: bm_fable, bm_george, bm_lewis, bm_daniel, bf_emma, bf_isabella.", placeholder: "bm_fable" },
    { key: "voice.voice", label: "Fallback macOS voice", kind: "setting", optional: true, help: "Used when voice.engine is `say` or Kokoro is unavailable. A name from `say -v ?` (default Daniel).", placeholder: "Daniel" },
  ],
  guidance: "macos_notify is for brief, glanceable updates when the user is at the Mac. speak is for when they asked to be told aloud (voice.enabled). Keep both to one or two sentences; never put secrets in a banner.",
  status: () => macStatus(["osascript", "say"], "Ready. Banners appear if Notifications are allowed for the app running the daemon (Script Editor/osascript on first use)."),
  tools: () => [
    defineTool({
      name: "macos_notify",
      description: "Post a banner in macOS Notification Center with a title, optional subtitle and body text, optionally with sound and/or spoken aloud. Use for short local alerts while the user is at the Mac.",
      inputSchema: NotifyInput,
      risk: "write",
      async run(ctx, input) {
        let script = `display notification ${asString(input.text)} with title ${asString(input.title)}`;
        if (input.subtitle) script += ` subtitle ${asString(input.subtitle)}`;
        if (input.sound) script += ` sound name "default"`;
        const r = await runOsa(script, { timeoutMs: 10_000, app: "Notification Center" });
        if (!r.ok) return errorResult(`Notification failed: ${r.error}`);
        let spoken = "";
        if (input.speak) {
          const h = await hostSpeak(ctx, input.text);
          if (h) spoken = h.ok ? ` Spoken (${h.detail}).` : ` Speech failed: ${h.detail}.`;
          else {
            const voice = ctx.getSetting<string>("voice.voice", "Daniel") || "Daniel";
            const s = await speak(input.text, voice);
            spoken = s.ok ? ` Spoken${s.error ? ` (${s.error})` : ""}.` : ` Speech failed: ${s.error}.`;
          }
        }
        return textResult(`Notification shown: "${input.title}".${spoken}`, `notified: ${input.title}`);
      },
    }),
    defineTool({
      name: "speak",
      description: "Speak text aloud through the Mac's speakers with JARVIS's voice (Kokoro local neural TTS, British male bm_fable by default; macOS `say` fallback). Queued so utterances never overlap; blocks until finished. Use when the user wants to hear the answer or an alert.",
      inputSchema: SpeakInput,
      risk: "write",
      async run(ctx, input) {
        const h = await hostSpeak(ctx, input.text, input.voice, input.rate);
        if (h) {
          if (!h.ok) return errorResult(`speech failed: ${h.detail}`);
          return textResult(`Spoke ${input.text.length} characters with ${h.detail}.`, "spoke");
        }
        const voice = input.voice ?? (ctx.getSetting<string>("voice.voice", "Daniel") || "Daniel");
        const s = await speak(input.text, voice, input.rate);
        if (!s.ok) return errorResult(`say failed: ${s.error}`);
        return textResult(`Spoke ${input.text.length} characters with voice ${voice}${s.error ? ` (${s.error})` : ""}.`, "spoke");
      },
    }),
  ],
  async selfTest() {
    const t0 = Date.now();
    if (!which("say") || !which("osascript")) return { ok: false, detail: "say or osascript missing.", durationMs: Date.now() - t0 };
    const r = await runCmd(["say", "-v", "?"], { timeoutMs: 8000 });
    const voices = r.stdout.split("\n").filter(Boolean).length;
    const hasDaniel = /^Daniel\b/m.test(r.stdout);
    return { ok: r.exitCode === 0, detail: `${voices} voices installed${hasDaniel ? ", Daniel available" : ", Daniel NOT installed (System Settings → Accessibility → Spoken Content → System voice → Manage voices)"}. Banner not posted during self-test.`, durationMs: Date.now() - t0 };
  },
};
