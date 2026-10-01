import { describe, expect, test } from "bun:test";
import { isEmailAddress, parseAddress, parseList, plainText, splitText, subjectFor, truncateText } from "../text";

describe("plainText", () => {
  test("strips markdown while keeping link urls", () => {
    expect(plainText("# Title\n\n**bold** and _it_ with `code` and [docs](https://x.y/z)\n- one\n- two")).toBe("Title\n\nbold and it with code and docs (https://x.y/z)\n• one\n• two");
  });
  test("keeps underscores inside identifiers", () => {
    expect(plainText("set JARVIS_API and snake_case")).toBe("set JARVIS_API and snake_case");
  });
});

describe("splitText / truncateText", () => {
  test("splits on paragraph boundaries under the cap", () => {
    const text = `${"a".repeat(30)}\n\n${"b".repeat(30)}\n\n${"c".repeat(30)}`;
    const parts = splitText(text, 70);
    expect(parts.length).toBe(2);
    expect(parts.every((p) => p.length <= 70)).toBe(true);
    expect(parts.join("\n\n").replace(/\s/g, "")).toBe(text.replace(/\s/g, ""));
  });
  test("hard-cuts text without separators", () => {
    expect(splitText("x".repeat(25), 10)).toEqual(["xxxxxxxxxx", "xxxxxxxxxx", "xxxxx"]);
    expect(splitText("short", 10)).toEqual(["short"]);
  });
  test("truncate prefers a word boundary and ends with an ellipsis", () => {
    const t = truncateText("the quick brown fox jumps over the lazy dog", 20);
    expect(t.length).toBeLessThanOrEqual(20);
    expect(t.endsWith("…")).toBe(true);
    expect(truncateText("short", 20)).toBe("short");
  });
});

describe("e-mail helpers", () => {
  test("subjectFor uses the first line only when there is a body", () => {
    expect(subjectFor("Just one line.")).toBe("JARVIS");
    expect(subjectFor("## Tomorrow's plan:\n\nThree meetings, one deadline.")).toBe("Tomorrow's plan");
    expect(subjectFor(`${"x".repeat(200)}\nbody`).length).toBeLessThanOrEqual(120);
  });
  test("parseAddress handles display names and bare addresses", () => {
    expect(parseAddress('"Jane Doe" <Jane@Example.com>')).toEqual({ address: "jane@example.com", name: "Jane Doe" });
    expect(parseAddress("bob@x.io")).toEqual({ address: "bob@x.io" });
    expect(parseAddress("Bob <bob@x.io>").name).toBe("Bob");
  });
  test("isEmailAddress / parseList", () => {
    expect(isEmailAddress("a@b.co")).toBe(true);
    expect(isEmailAddress("nope")).toBe(false);
    expect(parseList("a@b.co, c@d.e;  a@b.co\nf@g.h")).toEqual(["a@b.co", "c@d.e", "f@g.h"]);
    expect(parseList(["x", " y "])).toEqual(["x", "y"]);
    expect(parseList("")).toEqual([]);
  });
});
