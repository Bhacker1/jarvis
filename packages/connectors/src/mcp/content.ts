// MCP CallToolResult → JARVIS ToolResult (pure, unit-tested).
import type { ToolResult, ToolResultContent } from "@jarvis/core";
import { capText, MODEL_TEXT_CAP } from "../_util/dev-common";

type Rec = Record<string, unknown>;

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** Normalise `image/jpg` → `image/jpeg`; returns null for unsupported types. */
export function normalizeImageType(mime: unknown): ImageMediaType | null {
  const m = String(mime ?? "").toLowerCase().split(";")[0]!.trim();
  const fixed = m === "image/jpg" ? "image/jpeg" : m;
  return IMAGE_TYPES.has(fixed) ? (fixed as ImageMediaType) : null;
}

/** Map one MCP content block. Unknown/unsupported blocks become a descriptive text block. */
export function mapMcpContentBlock(block: unknown): ToolResultContent[] {
  if (!block || typeof block !== "object") return [{ type: "text", text: String(block ?? "") }];
  const b = block as Rec;
  switch (b.type) {
    case "text":
      return [{ type: "text", text: typeof b.text === "string" ? b.text : JSON.stringify(b.text ?? "") }];
    case "image": {
      const mt = normalizeImageType(b.mimeType);
      if (mt && typeof b.data === "string" && b.data) return [{ type: "image", mediaType: mt, dataBase64: b.data }];
      return [{ type: "text", text: `[image omitted: unsupported type ${String(b.mimeType ?? "unknown")}]` }];
    }
    case "audio":
      return [{ type: "text", text: `[audio content (${String(b.mimeType ?? "unknown type")}, ${typeof b.data === "string" ? Math.round((b.data.length * 3) / 4) : 0} bytes) omitted — not renderable to the model]` }];
    case "resource": {
      const r = (b.resource ?? {}) as Rec;
      const uri = typeof r.uri === "string" ? r.uri : "";
      const mime = typeof r.mimeType === "string" ? r.mimeType : "";
      if (typeof r.text === "string") {
        const header = uri ? `[resource ${uri}${mime ? ` (${mime})` : ""}]\n` : "";
        if (/json/i.test(mime)) {
          try {
            return [{ type: "json", value: { uri, mimeType: mime, data: JSON.parse(r.text) } }];
          } catch {
            /* fall through to text */
          }
        }
        return [{ type: "text", text: header + r.text }];
      }
      if (typeof r.blob === "string") {
        const mt = normalizeImageType(mime);
        if (mt) return [{ type: "image", mediaType: mt, dataBase64: r.blob }];
        return [{ type: "text", text: `[binary resource ${uri || "(no uri)"}${mime ? ` (${mime})` : ""}, ${Math.round((r.blob.length * 3) / 4)} bytes omitted]` }];
      }
      return [{ type: "text", text: `[resource ${uri || "(empty)"}]` }];
    }
    case "resource_link": {
      const name = typeof b.name === "string" ? b.name : "";
      const uri = typeof b.uri === "string" ? b.uri : "";
      const desc = typeof b.description === "string" ? ` — ${b.description}` : "";
      return [{ type: "text", text: `[resource link${name ? ` "${name}"` : ""}: ${uri}${desc}]` }];
    }
    default:
      return [{ type: "json", value: b }];
  }
}

/**
 * Convert a full CallToolResult. `structuredContent` is appended as a json block
 * when present and not already duplicated by a text block containing the same JSON.
 * Text blocks are capped so one chatty server cannot blow the context.
 */
export function mapMcpResult(result: unknown, opts: { textCap?: number } = {}): ToolResult {
  const r = (result ?? {}) as Rec;
  const cap = opts.textCap ?? MODEL_TEXT_CAP;
  const blocks = Array.isArray(r.content) ? r.content : [];
  let content: ToolResultContent[] = [];
  for (const b of blocks) content.push(...mapMcpContentBlock(b));
  if (r.structuredContent !== undefined && r.structuredContent !== null) {
    const asText = safeStringify(r.structuredContent);
    const dup = content.some((c) => c.type === "text" && c.text.trim() === asText);
    if (!dup) content.push({ type: "json", value: r.structuredContent });
  }
  // Cap total text budget across blocks (largest blocks first lose the most).
  let budget = cap;
  content = content.map((c) => {
    if (c.type !== "text") return c;
    const t = capText(c.text, Math.max(200, budget));
    budget = Math.max(0, budget - t.length);
    return { type: "text", text: t };
  });
  if (!content.length) content = [{ type: "text", text: r.isError ? "(tool reported an error without details)" : "(no content)" }];
  const isError = Boolean(r.isError);
  const firstText = content.find((c) => c.type === "text") as { text: string } | undefined;
  const summary = firstText ? firstLine(firstText.text) : content[0]!.type === "image" ? "image" : "structured result";
  return { content, isError, summary: isError ? `error: ${summary}` : summary };
}

function firstLine(s: string, max = 120): string {
  const line = s.split("\n").find((l) => l.trim()) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/**
 * Normalise an MCP tool's `inputSchema` into something the Anthropic tools API
 * accepts as `input_schema`: always `type: "object"` with a `properties` map.
 */
export function normalizeInputSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return { type: "object", properties: {} };
  const s = { ...(schema as Rec) };
  delete s.$schema;
  if (s.type !== "object") s.type = "object";
  if (!s.properties || typeof s.properties !== "object") s.properties = {};
  if (s.required !== undefined && !Array.isArray(s.required)) delete s.required;
  return s;
}
