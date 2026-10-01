// Channel command parsing (MK2-SPEC §9): `/new`, `/status`, `approve|deny <code>`,
// bare `yes|no`, `/quiet 2h`. Pure; the agent service acts on the result.

export type ChannelCommand =
  | { kind: "new" }
  | { kind: "status" }
  | { kind: "approve"; code: string | null }
  | { kind: "deny"; code: string | null }
  | { kind: "quiet"; minutes: number }
  | { kind: "help" }
  | { kind: "message"; text: string };

/** Approval codes are 4 (occasionally 6) chars from an unambiguous alphabet, or a full id. */
const CODE_RE = /^[A-Za-z0-9_-]{4,64}$/;
const APPROVE_WORDS = new Set(["approve", "approved", "yes", "y", "ok", "okay", "confirm", "go", "allow", "/approve", "/yes"]);
const DENY_WORDS = new Set(["deny", "denied", "no", "n", "reject", "cancel", "decline", "stop", "/deny", "/no"]);

export function parseChannelCommand(raw: string): ChannelCommand {
  const text = (raw ?? "").trim();
  if (!text) return { kind: "message", text: "" };
  const lower = text.toLowerCase();

  if (/^\/(new|reset|clear)$/.test(lower)) return { kind: "new" };
  if (/^\/(status|st)$/.test(lower)) return { kind: "status" };
  if (/^\/(help|\?)$/.test(lower)) return { kind: "help" };

  const quiet = /^\/quiet(?:\s+(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes)?)?$/.exec(lower);
  if (quiet) return { kind: "quiet", minutes: quietMinutes(quiet[1], quiet[2]) };

  const words = text.split(/\s+/);
  if (words.length <= 2) {
    const verb = words[0]!.toLowerCase().replace(/[.!,]+$/, "");
    const code = words[1]?.replace(/[.!,]+$/, "") ?? null;
    if (code !== null && !CODE_RE.test(code)) return { kind: "message", text };
    if (APPROVE_WORDS.has(verb)) return { kind: "approve", code: code ? code.toUpperCase() : null };
    if (DENY_WORDS.has(verb)) return { kind: "deny", code: code ? code.toUpperCase() : null };
  }

  return { kind: "message", text };
}

function quietMinutes(amount: string | undefined, unit: string | undefined): number {
  const n = amount ? Number(amount) : 1;
  const value = Number.isFinite(n) && n > 0 ? n : 1;
  const u = unit ?? (amount ? "h" : "h");
  const minutes = u.startsWith("h") ? value * 60 : value;
  // 1 minute … 7 days
  return Math.min(7 * 24 * 60, Math.max(1, Math.round(minutes)));
}

/** Human-readable duration for replies ("2h", "45m", "1h 30m"). */
export function formatMinutes(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (h && rest) return `${h}h ${rest}m`;
  if (h) return `${h}h`;
  return `${rest}m`;
}

/** Split long replies for channels with a hard length cap (Telegram 4096). Splits on paragraph/line/space. */
export function splitForChannel(text: string, maxLength: number): string[] {
  const t = text ?? "";
  if (!Number.isFinite(maxLength) || maxLength <= 0 || t.length <= maxLength) return [t];
  const parts: string[] = [];
  let rest = t;
  while (rest.length > maxLength) {
    let cut = -1;
    for (const sep of ["\n\n", "\n", " "]) {
      const idx = rest.lastIndexOf(sep, maxLength);
      if (idx >= Math.floor(maxLength * 0.4)) {
        cut = idx;
        break;
      }
    }
    if (cut <= 0) cut = maxLength;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}
