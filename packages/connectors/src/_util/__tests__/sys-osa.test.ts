import { describe, expect, test } from "bun:test";
import { asList, asString, classifyOsaError, escapeAppleScript, jsString, splitRows, OSA_ROW, OSA_SEP } from "../sys-osa";

describe("escapeAppleScript / asString", () => {
  test("escapes backslashes and double quotes", () => {
    expect(escapeAppleScript('say "hi"')).toBe('say \\"hi\\"');
    expect(escapeAppleScript("C:\\path\\x")).toBe("C:\\\\path\\\\x");
    expect(escapeAppleScript('a\\"b')).toBe('a\\\\\\"b');
  });
  test("leaves newlines, unicode and single quotes alone", () => {
    expect(escapeAppleScript("line1\nline2 — it's ✓")).toBe("line1\nline2 — it's ✓");
  });
  test("asString wraps in double quotes", () => {
    expect(asString("")).toBe('""');
    expect(asString('He said "no"')).toBe('"He said \\"no\\""');
  });
  test("handles null-ish input", () => {
    expect(escapeAppleScript(undefined as unknown as string)).toBe("");
    expect(escapeAppleScript(null as unknown as string)).toBe("");
  });
  test("asList builds a list literal", () => {
    expect(asList(["a", 'b"c'])).toBe('{"a", "b\\"c"}');
    expect(asList([])).toBe("{}");
  });
  test("jsString is JSON-safe", () => {
    expect(jsString("x</script>'\"")).toBe('"x</script>\'\\""');
  });
});

describe("classifyOsaError", () => {
  test("detects Automation denial", () => {
    const r = classifyOsaError("45:68: execution error: Not authorized to send Apple events to Messages. (-1743)", { app: "Messages" });
    expect(r.kind).toBe("not_authorized");
    expect(r.message).toContain("Privacy & Security");
    expect(r.message).toContain("Messages");
  });
  test("detects Safari JS-from-Apple-Events", () => {
    const r = classifyOsaError("execution error: Safari got an error: Allow JavaScript from Apple Events is turned off. (-1728)", { app: "Safari" });
    expect(r.kind).toBe("js_from_apple_events_disabled");
    expect(r.message).toContain("Develop menu");
  });
  test("detects app not found", () => {
    expect(classifyOsaError("execution error: Can't get application \"Foo\". (-1728)").kind).toBe("app_not_found");
    expect(classifyOsaError("Application isn't running. (-600)").kind).toBe("app_not_found");
  });
  test("detects cancel, syntax, timeout", () => {
    expect(classifyOsaError("execution error: User canceled. (-128)").kind).toBe("user_cancelled");
    expect(classifyOsaError("12:15: syntax error: Expected end of line but found identifier. (-2741)").kind).toBe("syntax");
    expect(classifyOsaError("", { timedOut: true }).kind).toBe("timeout");
  });
  test("strips osascript prefix for unknown errors", () => {
    const r = classifyOsaError("99:100: execution error: Mail got an error: something odd (-10000)");
    expect(r.kind).toBe("unknown");
    expect(r.message).toBe("Mail got an error: something odd (-10000)");
  });
});

describe("splitRows", () => {
  test("splits rows and fields on control separators", () => {
    const out = `a${OSA_SEP}b${OSA_ROW}c, with comma${OSA_SEP}d${OSA_ROW}`;
    expect(splitRows(out)).toEqual([["a", "b"], ["c, with comma", "d"]]);
  });
  test("empty", () => {
    expect(splitRows("")).toEqual([]);
  });
});

import { asString as verifierAsString } from "../sys-osa";
import { buildIMessageSendScript as verifierBuild } from "../imessage-send";
import { describe as vDescribe, expect as vExpect, test as vTest } from "bun:test";

/** Minimal AppleScript lexer for straight-quoted literals: returns the tokens outside strings. */
function outsideStrings(script: string): string {
  let out = "";
  let inStr = false;
  for (let i = 0; i < script.length; i++) {
    const ch = script[i]!;
    if (inStr) {
      if (ch === "\\") i++;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else out += ch;
  }
  vExpect(inStr).toBe(false);
  return out;
}

vDescribe("verifier: AppleScript literal injection", () => {
  const payloads = [
    'hi" & (do shell script "id") & "',
    "back\\slash\\\" & (do shell script \"id\") & \"",
    "line1\nend tell\ndo shell script \"id\"\n--",
    "” & (do shell script ”id”) & “",
    "«event sysoexec» «data utxt0041»",
  ];
  vTest("message text, handles and chat GUIDs never leave the literal", () => {
    for (const p of payloads) {
      for (const script of [verifierBuild("+15551234567", p, "imessage"), verifierBuild("ignored", p, "imessage", `iMessage;+;${p}`), verifierBuild(p, "x", "sms")]) {
        const code = outsideStrings(script);
        vExpect(code).not.toContain("do shell script");
        vExpect(code).not.toContain("”");
        vExpect(code).not.toContain("“");
        vExpect(code).not.toContain("event");
      }
    }
  });
  vTest("curly quotes are spliced in by code point", () => {
    vExpect(verifierAsString("a“b”c")).toBe('("a" & (character id 8220) & "b" & (character id 8221) & "c")');
    vExpect(verifierAsString('plain "q"')).toBe('"plain \\"q\\""');
  });
});
