import { describe, expect, test } from "bun:test";
import { splitSentences, groupSentences, chunkWords, speakableText } from "../speech-text";

describe("splitSentences", () => {
  test("empty / whitespace → []", () => {
    expect(splitSentences("")).toEqual([]);
    expect(splitSentences("   \n ")).toEqual([]);
  });

  test("splits on . ! ? and keeps terminators", () => {
    expect(splitSentences("Good evening, sir. All systems are operational! Shall we begin?")).toEqual([
      "Good evening, sir.",
      "All systems are operational!",
      "Shall we begin?",
    ]);
  });

  test("single sentence without terminator is kept whole", () => {
    expect(splitSentences("Running diagnostics now")).toEqual(["Running diagnostics now"]);
  });

  test("abbreviations and initials do not split", () => {
    expect(splitSentences("Dr. Banner called at 3 p.m. today. He left a message.")).toEqual([
      "Dr. Banner called at 3 p.m. today.",
      "He left a message.",
    ]);
    expect(splitSentences("Meet J. Smith at noon. Bring the files.")).toEqual(["Meet J. Smith at noon.", "Bring the files."]);
  });

  test("decimals and URLs-ish tokens stay together", () => {
    expect(splitSentences("Pi is roughly 3.14 today. Version 2.0.1 shipped.")).toEqual([
      "Pi is roughly 3.14 today.",
      "Version 2.0.1 shipped.",
    ]);
  });

  test("ellipses and ?! runs are one boundary; trailing quotes attach", () => {
    expect(splitSentences('Well... I suppose. "Really?!" he said. Yes.')).toEqual([
      "Well...",
      "I suppose.",
      '"Really?!" he said.',
      "Yes.",
    ]);
  });

  test("newlines collapse to spaces", () => {
    expect(splitSentences("First line.\nSecond line.\n\nThird.")).toEqual(["First line.", "Second line.", "Third."]);
  });
});

describe("groupSentences", () => {
  test("empty → []", () => {
    expect(groupSentences("")).toEqual([]);
  });

  test("first group is the first sentence alone; then two per group", () => {
    const g = groupSentences("One. Two. Three. Four. Five. Six.");
    expect(g).toEqual(["One.", "Two. Three.", "Four. Five.", "Six."]);
  });

  test("single sentence → one group", () => {
    expect(groupSentences("Just the one, sir.")).toEqual(["Just the one, sir."]);
  });

  test("perGroup option", () => {
    expect(groupSentences("Alpha. Bravo. Charlie. Delta. Echo. Foxtrot. Golf.", { perGroup: 3 })).toEqual([
      "Alpha.",
      "Bravo. Charlie. Delta.",
      "Echo. Foxtrot. Golf.",
    ]);
  });

  test("maxChars closes a group early", () => {
    const long = "X" + "x".repeat(299) + ".";
    const g = groupSentences(`Intro. ${long} ${long} Short.`, { maxChars: 400 });
    expect(g[0]).toBe("Intro.");
    // 301 + 301 chars would exceed 400 → the two long sentences split; "Short." fits after the second.
    expect(g[1]).toBe(long);
    expect(g[2]).toBe(`${long} Short.`);
    expect(g.length).toBe(3);
  });

  test("an over-long sentence is chunked under hardMax so no request exceeds the daemon cap", () => {
    const words = Array.from({ length: 600 }, (_, i) => `word${i}`).join(" ") + ".";
    const g = groupSentences(words, { hardMax: 1800 });
    expect(g.length).toBeGreaterThan(1);
    for (const piece of g) expect(piece.length).toBeLessThanOrEqual(1800);
    expect(g.join(" ")).toBe(words);
  });

  test("joining all groups reproduces the normalised text", () => {
    const text = "Good evening, sir. The reactor is stable. Power at ninety percent. Shall I continue? Yes.";
    expect(groupSentences(text).join(" ")).toBe(text);
  });
});

describe("chunkWords", () => {
  test("short string untouched", () => {
    expect(chunkWords("hello world", 50)).toEqual(["hello world"]);
  });
  test("splits at word boundaries", () => {
    expect(chunkWords("aaa bbb ccc ddd", 7)).toEqual(["aaa bbb", "ccc ddd"]);
  });
  test("hard-slices a single giant word", () => {
    expect(chunkWords("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
  });
});

describe("speakableText", () => {
  test("strips markdown", () => {
    expect(speakableText("# Title\n\n**Bold** and _italic_, `code`, [link](http://x). \n- item")).toBe(
      "Title Bold and italic, code, link. item",
    );
  });
  test("code blocks are summarised", () => {
    expect(speakableText("Run this:\n```sh\nls\n```\nDone.")).toBe("Run this: code block omitted. Done.");
  });
});
