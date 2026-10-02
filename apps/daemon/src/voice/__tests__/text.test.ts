import { describe, expect, test } from "bun:test";
import { SPEAK_MAX_CHARS, plainify, speakableText, splitSentences } from "../text";

describe("speakableText", () => {
  test("strips markdown, links, bullets and collapses whitespace", () => {
    const md = "# Status\n\n**All systems** are _nominal_, sir.\n\n- `cpu` fine\n- see [the dashboard](https://example.com/x?y=1)\n\n> quoted";
    const out = speakableText(md);
    expect(out).toBe("Status All systems are nominal, sir. cpu fine see the dashboard quoted");
    expect(out).not.toMatch(/[#*_`>\[\]]/);
  });

  test("code fences keep their content, emoji dropped", () => {
    expect(speakableText("Run:\n```sh\nls -la\n```\nDone 🚀")).toBe("Run: ls -la Done");
  });

  test("caps at 2000 chars on a word boundary with an ellipsis", () => {
    const long = Array.from({ length: 600 }, (_, i) => `word${i}`).join(" ");
    const out = speakableText(long);
    expect(out.length).toBeLessThanOrEqual(SPEAK_MAX_CHARS + 1);
    expect(out.endsWith("…")).toBe(true);
    expect(out.slice(0, -1).endsWith(" ")).toBe(false);
    expect(/word\d+…$/.test(out)).toBe(true);
  });

  test("empty / whitespace-only / markup-only input yields empty string", () => {
    expect(speakableText("")).toBe("");
    expect(speakableText("   \n\t")).toBe("");
    expect(speakableText("**")).toBe(""); // unmatched emphasis survives plainify but has nothing to say
    expect(speakableText("... !!!")).toBe("");
    expect(speakableText("- \n- ")).toBe("");
  });

  test("plainify matches connectors semantics for links whose label equals the url", () => {
    expect(plainify("[https://a.b](https://a.b)")).toBe("https://a.b");
    expect(speakableText("Open https://example.com/long/path now")).toBe("Open a link now");
  });
});

describe("splitSentences", () => {
  test("splits on terminal punctuation followed by a capital", () => {
    expect(splitSentences("Good evening, sir. The reactor is at 94%! Shall I proceed?")).toEqual([
      "Good evening, sir.",
      "The reactor is at 94%!",
      "Shall I proceed?",
    ]);
  });
  test("keeps decimals and lowercase continuations together", () => {
    expect(splitSentences("It is 3.5 degrees. ok then")).toEqual(["It is 3.5 degrees. ok then"]);
  });
  test("returns [] for empty input", () => {
    expect(splitSentences("  ")).toEqual([]);
  });
});
