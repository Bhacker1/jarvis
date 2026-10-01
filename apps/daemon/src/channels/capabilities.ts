// Channel capability defaults (spec §9 / agent context). The agent asks for these
// per turn so it can write for the channel (markdown level, length cap, images).
import type { ChannelCapabilities } from "@jarvis/core";

/** The web UI (and the pulse/protocol pseudo-channels that render there). */
export const WEB_CAPABILITIES: ChannelCapabilities = { markdown: "full", maxLength: 20_000, images: true, inbound: true };

/** Anything we do not know: assume plain text, modest length, notify-only. */
export const PLAIN_CAPABILITIES: ChannelCapabilities = { markdown: "none", maxLength: 4_000, images: false, inbound: false };

/** Pseudo-channels that are not deliverable targets but render like the web UI. */
export const WEB_LIKE_CHANNELS: ReadonlySet<string> = new Set(["web", "pulse", "protocol", "agent", "ui"]);

/** Defaults when no registered Channel instance answers for `id`. */
export function defaultCapabilities(id: string | undefined | null): ChannelCapabilities {
  const key = String(id ?? "").trim().toLowerCase();
  if (!key || WEB_LIKE_CHANNELS.has(key)) return { ...WEB_CAPABILITIES };
  return { ...PLAIN_CAPABILITIES };
}

/** Fill any missing field of a (possibly partial) capabilities object. */
export function normalizeCapabilities(caps: Partial<ChannelCapabilities> | null | undefined, fallback: ChannelCapabilities = PLAIN_CAPABILITIES): ChannelCapabilities {
  const c = caps ?? {};
  return {
    markdown: c.markdown === "full" || c.markdown === "light" || c.markdown === "none" ? c.markdown : fallback.markdown,
    maxLength: typeof c.maxLength === "number" && Number.isFinite(c.maxLength) && c.maxLength > 0 ? Math.floor(c.maxLength) : fallback.maxLength,
    images: typeof c.images === "boolean" ? c.images : fallback.images,
    inbound: typeof c.inbound === "boolean" ? c.inbound : fallback.inbound,
  };
}
