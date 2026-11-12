// History hygiene for long conversations (token diet).
//
// Large tool results are only useful while the model is working with them. Once
// they are a few user turns old they are re-sent on every request (API provider)
// or replayed into the CLI prompt (claude-cli without a resumable session), so
// they are clipped to their head and tail. Recent turns are never touched.
import type { StoredMessage } from "../types";

export interface TrimToolResultOptions {
  /** User turns (counted from the newest) whose tool results stay intact. Default 3. */
  keepRecentTurns?: number;
  /** Only results longer than this many chars are clipped. Default 8000. */
  maxChars?: number;
  /** Chars kept from the start and from the end. Default 2000 each. */
  keepHead?: number;
  keepTail?: number;
}

export const TRIM_DEFAULTS = { keepRecentTurns: 3, maxChars: 8_000, keepHead: 2_000, keepTail: 2_000 } as const;

/** Head + marker + tail when `text` is longer than `maxChars`; otherwise unchanged. */
export function clipMiddle(text: string, maxChars: number = TRIM_DEFAULTS.maxChars, keepHead: number = TRIM_DEFAULTS.keepHead, keepTail: number = TRIM_DEFAULTS.keepTail): string {
  if (text.length <= maxChars || keepHead + keepTail >= text.length) return text;
  const omitted = text.length - keepHead - keepTail;
  return `${text.slice(0, keepHead)}\n…[${omitted} chars of an older tool result omitted]…\n${text.slice(text.length - keepTail)}`;
}

function isToolResultBlock(b: unknown): b is { type: "tool_result"; content?: unknown } {
  return !!b && typeof b === "object" && (b as { type?: unknown }).type === "tool_result";
}

/** A user message that starts a turn (typed by someone), not a tool-results carrier. */
function isTurnStart(m: StoredMessage): boolean {
  if (m.role !== "user") return false;
  const c = m.content;
  if (!Array.isArray(c)) return true;
  return !c.some(isToolResultBlock);
}

function trimBlockContent(content: unknown, o: Required<TrimToolResultOptions>): { value: unknown; changed: boolean } {
  if (typeof content === "string") {
    const v = clipMiddle(content, o.maxChars, o.keepHead, o.keepTail);
    return { value: v, changed: v !== content };
  }
  if (!Array.isArray(content)) return { value: content, changed: false };
  let changed = false;
  const value = content.map((part) => {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string") {
      const t = (part as { text: string }).text;
      const v = clipMiddle(t, o.maxChars, o.keepHead, o.keepTail);
      if (v !== t) {
        changed = true;
        return { ...(part as object), text: v };
      }
    }
    return part;
  });
  return { value: changed ? value : content, changed };
}

/**
 * Copy of `messages` where tool results older than the last `keepRecentTurns` user
 * turns are clipped to head + tail. Pure; messages that need no change are returned
 * as the same objects.
 */
export function trimOldToolResults(messages: readonly StoredMessage[], opts: TrimToolResultOptions = {}): StoredMessage[] {
  const o = { ...TRIM_DEFAULTS, ...opts } as Required<TrimToolResultOptions>;
  // Index of the first message belonging to the protected (recent) turns.
  let turns = 0;
  let protectFrom = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isTurnStart(messages[i]!)) {
      turns++;
      if (turns >= o.keepRecentTurns) {
        protectFrom = i;
        break;
      }
    }
  }
  if (turns < o.keepRecentTurns) return [...messages];
  return messages.map((m, i) => {
    if (i >= protectFrom || !Array.isArray(m.content)) return m;
    let changed = false;
    const content = (m.content as unknown[]).map((b) => {
      if (!isToolResultBlock(b)) return b;
      const r = trimBlockContent(b.content, o);
      if (!r.changed) return b;
      changed = true;
      return { ...b, content: r.value };
    });
    return changed ? { ...m, content } : m;
  });
}
