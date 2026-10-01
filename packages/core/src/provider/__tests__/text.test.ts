import { describe, expect, test } from "bun:test";
import { extractFirstJson, flattenText, textOnly, truncate } from "../../util/text";

describe("flattenText", () => {
  test("string content passes through", () => {
    expect(flattenText("hello")).toBe("hello");
  });

  test("joins text blocks, marks tools and images, skips thinking", () => {
    const content = [
      { type: "thinking", thinking: "secret reasoning", signature: "x" },
      { type: "text", text: "Checking your inbox." },
      { type: "tool_use", id: "t1", name: "gmail_search", input: { q: "unread" } },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    ];
    expect(flattenText(content)).toBe("Checking your inbox.\n[tool: gmail_search]\n[image]");
    expect(flattenText(content, { thinking: true })).toContain("secret reasoning");
    expect(textOnly(content)).toBe("Checking your inbox.");
  });

  test("tool_result blocks flatten their inner content and flag errors", () => {
    const content = [
      { type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "3 messages" }] },
      { type: "tool_result", tool_use_id: "b", is_error: true, content: "boom" },
    ];
    expect(flattenText(content)).toBe("3 messages\n[tool error] boom");
    expect(flattenText(content, { toolResults: false })).toBe("");
  });

  test("strips a leading <context> block from user text by default", () => {
    const content = [
      { type: "text", text: "<context>\nnow: 2026-10-01\n</context>" },
      { type: "text", text: "What's on today?" },
    ];
    expect(flattenText(content)).toBe("What's on today?");
    expect(flattenText(content, { stripContext: false })).toContain("now: 2026-10-01");
  });

  test("maxChars clamps the output", () => {
    expect(flattenText("abcdef", { maxChars: 3 })).toBe("abc");
  });

  test("tolerates null / undefined / unknown block types", () => {
    expect(flattenText(null)).toBe("");
    expect(flattenText([{ type: "web_search_tool_result", content: [] }, { type: "fallback" }])).toBe("");
  });
});

describe("extractFirstJson", () => {
  test("parses bare JSON", () => {
    expect(extractFirstJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractFirstJson("[1,2]")).toEqual([1, 2]);
  });

  test("parses fenced JSON with prose around it", () => {
    expect(extractFirstJson('Sure:\n```json\n{"facts": ["x"]}\n```\nDone.')).toEqual({ facts: ["x"] });
  });

  test("finds the first balanced block in prose, respecting strings with braces", () => {
    expect(extractFirstJson('Result: {"s": "a } b", "n": 2} trailing {')).toEqual({ s: "a } b", n: 2 });
  });

  test("returns undefined when nothing parses", () => {
    expect(extractFirstJson("no json here {oops")).toBeUndefined();
    expect(extractFirstJson("")).toBeUndefined();
  });
});

describe("truncate", () => {
  test("appends a marker only when needed", () => {
    expect(truncate("short", 10)).toBe("short");
    const t = truncate("x".repeat(100), 30);
    expect(t.length).toBe(30);
    expect(t.endsWith("[truncated]")).toBe(true);
  });
});
