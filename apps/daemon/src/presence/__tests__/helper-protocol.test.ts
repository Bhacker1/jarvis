// Swift helper wire protocol: one JSON object per stdout line.
import { describe, expect, test } from "bun:test";
import { LineSplitter, helperCommand, parseHelperLine } from "../helper-protocol";

describe("parseHelperLine", () => {
  test("parses every event type the helper emits", () => {
    expect(parseHelperLine('{"type":"hello","version":1,"pid":4242}')).toEqual({ type: "hello", version: 1, pid: 4242 });
    expect(parseHelperLine('{"type":"status","mic":"granted","speech":"denied","onDevice":true,"locale":"en-US","recognizerAvailable":true}')).toEqual({
      type: "status",
      mic: "granted",
      speech: "denied",
      onDevice: true,
      locale: "en-US",
      recognizerAvailable: true,
    });
    expect(parseHelperLine('{"type":"status","mic":"undetermined","speech":"undetermined","onDevice":null}')).toMatchObject({ onDevice: null });
    expect(parseHelperLine('{"type":"ready"}')).toEqual({ type: "ready" });
    expect(parseHelperLine('{"type":"partial","text":"jarvis what"}')).toEqual({ type: "partial", text: "jarvis what" });
    expect(parseHelperLine('{"type":"final","text":"jarvis what time is it"}')).toEqual({ type: "final", text: "jarvis what time is it" });
    expect(parseHelperLine('{"type":"session","event":"restart","reason":"timer","onDevice":true}')).toEqual({ type: "session", event: "restart", reason: "timer", onDevice: true });
    expect(parseHelperLine('{"type":"session","event":"start"}')).toEqual({ type: "session", event: "start" });
    expect(parseHelperLine('{"type":"level","rms":0.0123}')).toEqual({ type: "level", rms: 0.0123 });
    expect(parseHelperLine('{"type":"paused"}')).toEqual({ type: "paused" });
    expect(parseHelperLine('{"type":"resumed"}')).toEqual({ type: "resumed" });
    expect(parseHelperLine('{"type":"error","code":"permission","message":"permissions missing: Microphone (denied)"}')).toEqual({ type: "error", code: "permission", message: "permissions missing: Microphone (denied)" });
    expect(parseHelperLine('{"type":"bye","reason":"quit"}')).toEqual({ type: "bye", reason: "quit" });
  });

  test("tolerates noise: blank lines, linker warnings, crash text, non-objects, unknown types", () => {
    expect(parseHelperLine("")).toBeNull();
    expect(parseHelperLine("   ")).toBeNull();
    expect(parseHelperLine("ld: warning: object file was built for newer macOS")).toBeNull();
    expect(parseHelperLine("{not json")).toBeNull();
    expect(parseHelperLine("[1,2]")).toBeNull();
    expect(parseHelperLine('{"type":"wat"}')).toBeNull();
    expect(parseHelperLine('{"version":1}')).toBeNull();
  });

  test("coerces bad field values instead of throwing", () => {
    expect(parseHelperLine('{"type":"level","rms":"loud"}')).toEqual({ type: "level", rms: 0 });
    expect(parseHelperLine('{"type":"level","rms":5}')).toEqual({ type: "level", rms: 1 });
    expect(parseHelperLine('{"type":"level","rms":-1}')).toEqual({ type: "level", rms: 0 });
    expect(parseHelperLine('{"type":"partial"}')).toEqual({ type: "partial", text: "" });
    expect(parseHelperLine('{"type":"status","mic":"maybe","speech":42}')).toMatchObject({ mic: "unknown", speech: "unknown" });
    expect(parseHelperLine('{"type":"error"}')).toEqual({ type: "error", code: "unknown", message: "" });
    expect(parseHelperLine('{"type":"hello","version":"x"}')).toEqual({ type: "hello", version: 0, pid: 0 });
  });
});

describe("LineSplitter", () => {
  test("reassembles lines across chunk boundaries and flushes the tail", () => {
    const s = new LineSplitter();
    const enc = new TextEncoder();
    expect(s.push(enc.encode('{"type":"hel'))).toEqual([]);
    expect(s.push(enc.encode('lo","version":1,"pid":1}\n{"type":"ready"}\n{"type":"par'))).toEqual(['{"type":"hello","version":1,"pid":1}', '{"type":"ready"}']);
    expect(s.push('tial","text":"a"}\r\n')).toEqual(['{"type":"partial","text":"a"}']);
    expect(s.push("tail without newline")).toEqual([]);
    expect(s.flush()).toEqual(["tail without newline"]);
    expect(s.flush()).toEqual([]);
  });

  test("multi-byte UTF-8 split across chunks decodes correctly", () => {
    const s = new LineSplitter();
    const bytes = new TextEncoder().encode('{"type":"partial","text":"café"}\n');
    const cut = bytes.indexOf(0xa9); // second byte of "é"
    expect(s.push(bytes.slice(0, cut))).toEqual([]);
    const lines = s.push(bytes.slice(cut));
    expect(parseHelperLine(lines[0]!)).toEqual({ type: "partial", text: "café" });
  });
});

describe("helperCommand", () => {
  test("one JSON object per line", () => {
    expect(helperCommand("pause")).toBe('{"cmd":"pause"}\n');
    expect(helperCommand("quit")).toBe('{"cmd":"quit"}\n');
  });
});
