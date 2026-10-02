// Redaction for tool inputs before they leave the daemon over the API.
// The audit log (tool_calls) and approvals keep the full input so a re-run or
// a review stays faithful, but `GET /api/tools/calls` and `GET /api/approvals`
// must not disclose what `GET /api/mcp` already masks (env values, tokens,
// Authorization headers). Keys matching the shared secret pattern are masked,
// and every value inside an `env` / `headers` map is masked regardless of key.
const SECRET_KEY = /(token|secret|password|passwd|api[_-]?key|authorization|credential|private[_-]?key|cookie)/i;
const MASK_ALL_VALUES = /^(env|headers)$/i;
const MASK = "•••";
const MAX_DEPTH = 8;

function maskValue(v: unknown): unknown {
  if (v && typeof v === "object") return redactToolInput(v);
  return MASK;
}

/** Returns a copy of `input` with secret-looking values replaced by `•••`. */
export function redactToolInput(input: unknown, depth = 0): unknown {
  if (!input || typeof input !== "object" || depth > MAX_DEPTH) return input;
  if (Array.isArray(input)) return input.map((v) => redactToolInput(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (MASK_ALL_VALUES.test(k) && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([ek, ev]) => [ek, ev && typeof ev === "object" ? redactToolInput(ev, depth + 1) : MASK]));
    } else if (SECRET_KEY.test(k)) {
      out[k] = maskValue(v);
    } else {
      out[k] = redactToolInput(v, depth + 1);
    }
  }
  return out;
}

/** Same record with its `input` redacted (shape-preserving, so both core and shared rows work). */
export const redactToolCall = <T extends { input?: unknown }>(r: T): T => ({ ...r, input: redactToolInput(r.input) });
export const redactApproval = redactToolCall;
