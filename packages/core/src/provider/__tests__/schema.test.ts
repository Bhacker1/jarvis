import { describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import { isStrictCompatible, toolInputJsonSchema, zodToJsonSchema } from "../../util/schema";

describe("zodToJsonSchema", () => {
  test("converts a plain object with descriptions and required fields", () => {
    const schema = z.object({
      query: z.string().describe("Search query"),
      limit: z.number().int().optional().describe("Max results"),
    });
    const json = zodToJsonSchema(schema);
    expect(json.type).toBe("object");
    expect(json.$schema).toBeUndefined();
    const props = json.properties as Record<string, Record<string, unknown>>;
    expect(props.query.type).toBe("string");
    expect(props.query.description).toBe("Search query");
    expect(props.limit.type).toBe("integer");
    expect(json.required).toEqual(["query"]);
    expect(json.additionalProperties).toBe(false);
  });

  test("wraps non-object roots so the API accepts them", () => {
    const json = zodToJsonSchema(z.string());
    expect(json.type).toBe("object");
    expect((json.properties as Record<string, unknown>).value).toEqual({ type: "string" });
    expect(json.required).toEqual(["value"]);
  });

  test("never throws on unrepresentable types", () => {
    const json = zodToJsonSchema(z.object({ when: z.date(), cb: z.function() }));
    expect(json.type).toBe("object");
  });
});

describe("isStrictCompatible", () => {
  test("simple closed object → strict", () => {
    const { strict } = toolInputJsonSchema(z.object({ a: z.string(), b: z.boolean().optional(), tags: z.array(z.string()) }));
    expect(strict).toBe(true);
  });

  test("nested objects and enums stay strict when every object is closed", () => {
    const { strict, schema } = toolInputJsonSchema(
      z.object({
        kind: z.enum(["email", "sms"]),
        target: z.object({ id: z.string(), priority: z.literal(1) }),
      }),
    );
    expect(schema.additionalProperties).toBe(false);
    expect(strict).toBe(true);
  });

  test("nullable fields (anyOf with null) remain strict", () => {
    const { strict } = toolInputJsonSchema(z.object({ note: z.string().nullable() }));
    expect(strict).toBe(true);
  });

  test("open objects (additionalProperties true / missing) are not strict", () => {
    expect(isStrictCompatible({ type: "object", properties: { a: { type: "string" } } })).toBe(false);
    expect(isStrictCompatible({ type: "object", properties: {}, additionalProperties: true })).toBe(false);
    const { strict } = toolInputJsonSchema(z.object({ a: z.string() }).passthrough());
    expect(strict).toBe(false);
  });

  test("numeric / string constraints and records disable strict", () => {
    expect(toolInputJsonSchema(z.object({ n: z.number().min(1).max(5) })).strict).toBe(false);
    expect(toolInputJsonSchema(z.object({ s: z.string().regex(/^a/) })).strict).toBe(false);
    expect(toolInputJsonSchema(z.object({ r: z.record(z.string(), z.number()) })).strict).toBe(false);
  });

  test("$ref / $defs (recursion) and non-object roots are not strict", () => {
    expect(isStrictCompatible({ type: "object", additionalProperties: false, properties: { x: { $ref: "#/$defs/X" } }, $defs: {} })).toBe(false);
    expect(isStrictCompatible({ type: "string" })).toBe(false);
  });

  test("required entries must name existing properties", () => {
    expect(isStrictCompatible({ type: "object", additionalProperties: false, properties: { a: { type: "string" } }, required: ["b"] })).toBe(false);
  });

  test("tuples and arrays without items are not strict", () => {
    expect(isStrictCompatible({ type: "object", additionalProperties: false, properties: { a: { type: "array" } } })).toBe(false);
    expect(
      isStrictCompatible({ type: "object", additionalProperties: false, properties: { a: { type: "array", items: [{ type: "string" }] } } }),
    ).toBe(false);
  });
});
