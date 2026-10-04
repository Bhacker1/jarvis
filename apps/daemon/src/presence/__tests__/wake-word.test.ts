// Wake-word matcher (@jarvis/shared presence): fuzzy "jarvis", custom words, stop phrases.
import { describe, expect, test } from "bun:test";
import { isStopPhrase, matchWakeWord, wakeWordRegex } from "@jarvis/shared";

describe("wakeWordRegex / matchWakeWord", () => {
  test("default word matches 'jarvis' and common mis-hearings, case-insensitively", () => {
    for (const heard of ["jarvis", "Jarvis", "JARVIS", "jaris", "jarves", "jarvus", "charvis", "jervis"]) {
      expect(wakeWordRegex().test(`hey ${heard} what time is it`)).toBe(true);
    }
  });

  test("does not fire inside other words or on unrelated speech", () => {
    expect(wakeWordRegex().test("the jarvisian era")).toBe(false);
    expect(wakeWordRegex().test("turn on the lights please")).toBe(false);
    expect(wakeWordRegex().test("javascript is fine")).toBe(false);
    expect(matchWakeWord("")).toBeNull();
  });

  test("returns the text after the LAST summons, stripped of punctuation", () => {
    const m = matchWakeWord("jarvis, um, jarvis: what's the weather?");
    expect(m).not.toBeNull();
    expect(m!.after).toBe("what's the weather?");
    expect(m!.before).toBe("jarvis, um,");
    expect(m!.matched.toLowerCase()).toBe("jarvis");
  });

  test("wake word alone yields an empty `after`", () => {
    const m = matchWakeWord("Jarvis");
    expect(m).toMatchObject({ index: 0, after: "", before: "" });
  });

  test("custom wake words match on word boundaries and tolerate extra spaces inside phrases", () => {
    expect(matchWakeWord("okay computer open mail", "computer")?.after).toBe("open mail");
    expect(matchWakeWord("hey  friday   what's new", "hey friday")?.after).toBe("what's new");
    expect(matchWakeWord("supercomputer online", "computer")).toBeNull();
    // Regex metacharacters in a custom word are escaped.
    expect(matchWakeWord("a.b test", "a.b")?.after).toBe("test");
    expect(matchWakeWord("axb test", "a.b")).toBeNull();
  });
});

describe("isStopPhrase", () => {
  test("accepts the usual cancel words with optional lead-ins and tails", () => {
    for (const s of ["stop", "Stop.", "never mind", "nevermind", "cancel", "cancel that", "forget it", "okay stop", "jarvis, stop", "no, never mind", "stop please", "that's enough", "be quiet"]) {
      expect(isStopPhrase(s)).toBe(true);
    }
  });

  test("rejects commands that merely contain a stop word", () => {
    for (const s of ["stop the music", "cancel my 3pm meeting", "never mind the weather, what's the time", "what time is it", ""]) {
      expect(isStopPhrase(s)).toBe(false);
    }
  });
});
