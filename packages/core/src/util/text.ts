// Flatten provider-native content blocks (Anthropic shapes) into plain text, and
// recover JSON from model output robustly. No provider imports — works on `unknown`.

export interface FlattenOptions {
  /** Include a marker for tool_use blocks, e.g. "[tool: gmail_search]". Default true. */
  toolUse?: boolean;
  /** Include the text inside tool_result blocks. Default true. */
  toolResults?: boolean;
  /** Include thinking text. Default false (it is noise for search/UI). */
  thinking?: boolean;
  /** Include "[image]" / "[document]" markers. Default true. */
  attachments?: boolean;
  /** Drop a leading `<context>…</context>` block (the volatile per-turn context). Default true. */
  stripContext?: boolean;
  /** Hard cap on the returned length (chars). Default: unlimited. */
  maxChars?: number;
}

// Also consumes the extra closing tags of the doubly wrapped blocks older builds stored.
const CONTEXT_RE = /^\s*<context>[\s\S]*?<\/context>\s*(?:<\/context>\s*)*/;

/**
 * The per-turn context as one `<context>…</context>` block. Idempotent: the persona
 * renderer already returns a wrapped block, and wrapping it again left a stray closing
 * tag in every place that strips the block (history replay, search text, summaries).
 */
export function wrapContext(ctx: string): string {
  const t = ctx.trim();
  return /^<context>[\s\S]*<\/context>$/.test(t) ? t : `<context>\n${t}\n</context>`;
}

/** Turn an Anthropic content value (string or block array) into readable text. */
export function flattenText(content: unknown, opts: FlattenOptions = {}): string {
  const o = { toolUse: true, toolResults: true, thinking: false, attachments: true, stripContext: true, ...opts };
  const parts: string[] = [];

  const pushText = (s: unknown) => {
    if (typeof s !== "string") return;
    const t = o.stripContext ? s.replace(CONTEXT_RE, "") : s;
    if (t.trim()) parts.push(t);
  };

  const walk = (c: unknown) => {
    if (c == null) return;
    if (typeof c === "string") return pushText(c);
    if (Array.isArray(c)) {
      for (const b of c) walk(b);
      return;
    }
    if (typeof c !== "object") return pushText(String(c));
    const b = c as Record<string, unknown>;
    switch (b.type) {
      case "text":
        pushText(b.text);
        break;
      case "thinking":
        if (o.thinking) pushText(b.thinking);
        break;
      case "redacted_thinking":
        break;
      case "tool_use":
      case "server_tool_use":
      case "mcp_tool_use":
        if (o.toolUse) parts.push(`[tool: ${typeof b.name === "string" ? b.name : "unknown"}]`);
        break;
      case "tool_result":
        if (o.toolResults) {
          const inner = flattenText(b.content, { ...o, stripContext: false });
          parts.push(b.is_error ? `[tool error] ${inner}`.trim() : inner);
        }
        break;
      case "image":
        if (o.attachments) parts.push("[image]");
        break;
      case "document":
        if (o.attachments) parts.push("[document]");
        break;
      default:
        // Unknown block (web_search_tool_result, fallback, compaction…): nothing user-facing.
        if (typeof b.text === "string") pushText(b.text);
    }
  };

  walk(content);
  let out = parts.filter(Boolean).join("\n").trim();
  if (o.maxChars !== undefined && out.length > o.maxChars) out = out.slice(0, o.maxChars);
  return out;
}

/** Text only — exactly what the user typed / the assistant said, nothing structural. */
export function textOnly(content: unknown): string {
  return flattenText(content, { toolUse: false, toolResults: false, thinking: false, attachments: false });
}

/**
 * Find and parse the first JSON value in free-form model output. Handles ```json fences,
 * leading prose, and trailing commentary. Returns undefined when nothing parses.
 */
export function extractFirstJson(text: string): unknown {
  if (!text) return undefined;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = [fenced?.[1], text].filter((s): s is string => typeof s === "string");
  for (const src of candidates) {
    const direct = tryParse(src.trim());
    if (direct !== undefined) return direct;
    const found = scanBalanced(src);
    if (found !== undefined) return found;
  }
  return undefined;
}

function tryParse(s: string): unknown {
  if (!s) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/** Walk the string, find the first `{`/`[`, and return the first balanced block that parses. */
function scanBalanced(s: string): unknown {
  for (let start = 0; start < s.length; start++) {
    const open = s[start];
    if (open !== "{" && open !== "[") continue;
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") {
        depth--;
        if (depth === 0) {
          if (ch === close) {
            const parsed = tryParse(s.slice(start, i + 1));
            if (parsed !== undefined) return parsed;
          }
          break;
        }
      }
    }
  }
  return undefined;
}

/** Clamp text for a tool result / prompt, appending a marker when truncated. */
export function truncate(text: string, max: number, marker = "\n…[truncated]"): string {
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - marker.length)) + marker;
}
