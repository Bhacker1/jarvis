import { describe, expect, test } from "bun:test";
import { parseMarkdown, parseInline, inlineToText, safeHref } from "../markdown";

describe("safeHref", () => {
  test("allows http/https/mailto/relative", () => {
    expect(safeHref("https://a.b")).toBe("https://a.b");
    expect(safeHref("http://a.b/c?d=e")).toBe("http://a.b/c?d=e");
    expect(safeHref("mailto:x@y.z")).toBe("mailto:x@y.z");
    expect(safeHref("/jarvis")).toBe("/jarvis");
    expect(safeHref("#anchor")).toBe("#anchor");
  });
  test("rejects javascript:/data:/vbscript:", () => {
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref(" JavaScript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html,hi")).toBeNull();
    expect(safeHref("")).toBeNull();
  });
});

describe("parseInline", () => {
  test("bold, italic, code, strikethrough", () => {
    const n = parseInline("a **b** _c_ `d` ~~e~~ *f*");
    expect(n.map((x) => x.type)).toEqual([
      "text", "strong", "text", "em", "text", "code", "text", "del", "text", "em",
    ]);
    expect(inlineToText(n)).toBe("a b c d e f");
  });
  test("links are parsed and unsafe ones are flattened to text", () => {
    const ok = parseInline("see [docs](https://x.y/z)");
    expect(ok[1]).toEqual({ type: "link", href: "https://x.y/z", children: [{ type: "text", text: "docs" }] });
    const bad = parseInline("[click](javascript:alert(1))");
    expect(bad).toEqual([{ type: "text", text: "click" }]);
  });
  test("bare urls become links without trailing punctuation", () => {
    const n = parseInline("Go to https://example.com/a. Done");
    expect(n[1]).toMatchObject({ type: "link", href: "https://example.com/a" });
    expect(inlineToText(n)).toBe("Go to https://example.com/a. Done");
  });
  test("snake_case is not italicised; inline code protects asterisks", () => {
    expect(parseInline("run_command and foo_bar_baz")).toEqual([{ type: "text", text: "run_command and foo_bar_baz" }]);
    expect(parseInline("`**not bold**`")).toEqual([{ type: "code", text: "**not bold**" }]);
  });
  test("raw HTML stays text (never markup)", () => {
    const n = parseInline("<script>alert(1)</script> & <b>x</b>");
    expect(n).toEqual([{ type: "text", text: "<script>alert(1)</script> & <b>x</b>" }]);
  });
  test("escapes", () => {
    expect(inlineToText(parseInline("\\*literal\\*"))).toBe("*literal*");
  });
});

describe("parseMarkdown", () => {
  test("paragraphs, headings, lists, code fences, quotes, hr", () => {
    const md = [
      "# Title",
      "",
      "Hello **sir**.",
      "Second line.",
      "",
      "- one",
      "- two",
      "  continued",
      "",
      "1. first",
      "2. second",
      "",
      "```ts",
      "const x = **1**;",
      "```",
      "",
      "> quoted",
      "",
      "---",
    ].join("\n");
    const b = parseMarkdown(md);
    expect(b.map((x) => x.type)).toEqual(["heading", "paragraph", "list", "list", "code", "quote", "hr"]);
    expect(b[0]).toMatchObject({ type: "heading", level: 1 });
    const p = b[1];
    if (p.type !== "paragraph") throw new Error("paragraph");
    expect(p.children.some((n) => n.type === "br")).toBe(true);
    const l1 = b[2];
    if (l1.type !== "list") throw new Error("list");
    expect(l1.ordered).toBe(false);
    expect(l1.items.length).toBe(2);
    expect(inlineToText(l1.items[1])).toBe("two\ncontinued");
    const l2 = b[3];
    if (l2.type !== "list") throw new Error("list");
    expect(l2.ordered).toBe(true);
    expect(l2.start).toBe(1);
    const c = b[4];
    if (c.type !== "code") throw new Error("code");
    expect(c.lang).toBe("ts");
    expect(c.text).toBe("const x = **1**;");
    const q = b[5];
    if (q.type !== "quote") throw new Error("quote");
    expect(q.children[0].type).toBe("paragraph");
  });

  test("unclosed fence consumes to EOF and does not throw", () => {
    const b = parseMarkdown("```\nabc\ndef");
    expect(b).toEqual([{ type: "code", lang: null, text: "abc\ndef" }]);
  });

  test("ordered list keeps its start number", () => {
    const b = parseMarkdown("3. three\n4. four");
    expect(b[0]).toMatchObject({ type: "list", ordered: true, start: 3 });
  });

  test("empty input → no blocks", () => {
    expect(parseMarkdown("")).toEqual([]);
    expect(parseMarkdown("\n\n  \n")).toEqual([]);
  });
});
