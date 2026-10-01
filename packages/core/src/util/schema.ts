// zod/v4 → JSON Schema for the Anthropic tools API, plus "strict" eligibility detection.
//
// Anthropic strict tool use (`strict: true` on the tool definition) guarantees the
// model's `tool_use.input` validates against the schema, but only a subset of JSON
// Schema is accepted. We therefore send `strict: true` only when the converted schema
// is "simple": a closed object tree (additionalProperties:false everywhere) built from
// a small keyword whitelist. Anything richer is still sent as a normal (non-strict)
// tool — the model follows it, we just lose the hard guarantee.
import { z } from "zod/v4";

export type JsonSchema = Record<string, unknown>;

/** Keywords allowed anywhere inside a strict-eligible schema. */
const STRICT_ALLOWED_KEYS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "description",
  "title",
  "enum",
  "const",
  "items",
  "default",
  "anyOf", // only for simple nullable unions, checked below
]);

/** Primitive JSON Schema types strict mode handles. */
const STRICT_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

const MAX_STRICT_DEPTH = 6;
const MAX_STRICT_PROPERTIES = 64;

/**
 * Convert a zod/v4 schema to a JSON Schema object suitable for `tools[].input_schema`.
 * - Uses the input side of transforms (what the model must produce).
 * - Unrepresentable types (functions, dates, bigint…) degrade to `{}` instead of throwing.
 * - Strips `$schema` and guarantees a top-level `type: "object"` (the API rejects anything else).
 */
export function zodToJsonSchema(schema: z.ZodType): JsonSchema {
  let out: JsonSchema;
  try {
    out = z.toJSONSchema(schema, { target: "draft-7", io: "input", unrepresentable: "any" }) as JsonSchema;
  } catch {
    out = { type: "object", properties: {}, additionalProperties: true };
  }
  delete out.$schema;
  closeObjects(out);
  if (out.type !== "object") {
    // Tools must take an object. Wrap anything else so the API accepts it.
    out = { type: "object", properties: { value: out }, required: ["value"], additionalProperties: false };
  }
  if (typeof out.properties !== "object" || out.properties === null) out.properties = {};
  return out;
}

/**
 * zod's input-side conversion leaves objects open even though `z.object()` strips unknown
 * keys. Mark every object node that says nothing about extra keys as closed, so the API
 * sees the schema the model must actually satisfy. `.passthrough()` / `.catchall()` set
 * `additionalProperties` explicitly and are left alone.
 */
function closeObjects(node: unknown): void {
  if (typeof node !== "object" || node === null) return;
  if (Array.isArray(node)) {
    for (const n of node) closeObjects(n);
    return;
  }
  const n = node as JsonSchema;
  const types = Array.isArray(n.type) ? n.type : [n.type];
  if (types.includes("object") && n.additionalProperties === undefined) n.additionalProperties = false;
  for (const key of ["properties", "$defs", "definitions"]) {
    const sub = n[key];
    if (typeof sub === "object" && sub !== null) for (const v of Object.values(sub as JsonSchema)) closeObjects(v);
  }
  for (const key of ["items", "anyOf", "oneOf", "allOf", "not", "additionalProperties", "prefixItems"]) {
    if (key in n) closeObjects(n[key]);
  }
}

/**
 * True when `schema` can be sent with `strict: true`.
 * Requirements: object root, `additionalProperties: false` on every object node, only
 * whitelisted keywords, no `$ref`/`$defs` (recursion), bounded depth and property count.
 */
export function isStrictCompatible(schema: JsonSchema): boolean {
  if (schema.type !== "object") return false;
  let propertyCount = 0;
  const visit = (node: unknown, depth: number): boolean => {
    if (depth > MAX_STRICT_DEPTH) return false;
    if (typeof node !== "object" || node === null || Array.isArray(node)) return false;
    const n = node as JsonSchema;
    for (const key of Object.keys(n)) if (!STRICT_ALLOWED_KEYS.has(key)) return false;

    if ("anyOf" in n) {
      // Allow only nullable unions: [X, {type:"null"}] where X is itself strict-simple.
      const variants = n.anyOf;
      if (!Array.isArray(variants) || variants.length === 0 || variants.length > 2) return false;
      const nonNull = variants.filter((v) => !(typeof v === "object" && v && (v as JsonSchema).type === "null"));
      if (nonNull.length !== 1) return false;
      return visit(nonNull[0], depth + 1);
    }

    const t = n.type;
    const types = Array.isArray(t) ? t : t === undefined ? [] : [t];
    if (types.length === 0 && !("enum" in n) && !("const" in n)) return false;
    for (const ty of types) if (typeof ty !== "string" || !STRICT_TYPES.has(ty)) return false;

    if (types.includes("object")) {
      if (n.additionalProperties !== false) return false;
      const props = n.properties;
      if (typeof props !== "object" || props === null) return false;
      const names = Object.keys(props as JsonSchema);
      propertyCount += names.length;
      if (propertyCount > MAX_STRICT_PROPERTIES) return false;
      if (n.required !== undefined) {
        if (!Array.isArray(n.required)) return false;
        for (const r of n.required) if (typeof r !== "string" || !names.includes(r)) return false;
      }
      for (const name of names) if (!visit((props as JsonSchema)[name], depth + 1)) return false;
    }
    if (types.includes("array")) {
      if (n.items === undefined) return false;
      if (Array.isArray(n.items)) return false; // tuples are not supported
      if (!visit(n.items, depth + 1)) return false;
    }
    return true;
  };
  return visit(schema, 0);
}

/**
 * One-shot helper for tool registration: JSON schema + whether to mark the tool strict.
 */
export function toolInputJsonSchema(schema: z.ZodType): { schema: JsonSchema; strict: boolean } {
  const json = zodToJsonSchema(schema);
  return { schema: json, strict: isStrictCompatible(json) };
}
