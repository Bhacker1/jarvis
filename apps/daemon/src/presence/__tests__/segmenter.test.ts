// UtteranceSegmenter with fake cumulative transcript streams (the Swift helper and
// Web Speech both emit cumulative text per recogniser session).
import { describe, expect, test } from "bun:test";
import { UtteranceSegmenter, type SegmenterEvent } from "@jarvis/shared";

function types(evs: SegmenterEvent[]) {
  return evs.map((e) => e.type);
}

/** Feed a growing transcript word by word, `stepMs` apart. Returns all events. */
function stream(seg: UtteranceSegmenter, words: string[], start: number, stepMs = 200, finalAtEnd = false): SegmenterEvent[] {
  const out: SegmenterEvent[] = [];
  let text = "";
  words.forEach((w, i) => {
    text = text ? `${text} ${w}` : w;
    const last = i === words.length - 1;
    out.push(...seg.push({ kind: finalAtEnd && last ? "final" : "partial", text, at: start + i * stepMs }));
  });
  return out;
}

describe("UtteranceSegmenter", () => {
  test("idle until the wake word; words after it are the utterance; silence ends it", () => {
    const seg = new UtteranceSegmenter({ silenceMs: 1200, maxMs: 12_000 });
    expect(seg.push({ kind: "partial", text: "so I was thinking", at: 0 })).toEqual([]);
    const evs = stream(seg, ["so", "I", "was", "thinking", "jarvis", "what", "time", "is", "it"], 1000);
    expect(types(evs)[0]).toBe("wake"); // "so I was thinking" produced nothing until the wake
    expect((evs[0] as { inline: string }).inline).toBe("");
    expect(types(evs).slice(1).every((t) => t === "hearing")).toBe(true);
    expect(seg.isCapturing).toBe(true);
    expect(seg.current).toBe("what time is it");
    const lastAt = 1000 + 8 * 200;
    expect(seg.tick(lastAt + 1100)).toEqual([]); // not yet silent long enough
    const done = seg.tick(lastAt + 1200);
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ type: "utterance", text: "what time is it", reason: "silence" });
    expect(seg.isCapturing).toBe(false);
  });

  test("a final result ends the utterance immediately", () => {
    const seg = new UtteranceSegmenter();
    const evs = stream(seg, ["jarvis", "turn", "off", "the", "lights"], 0, 100, true);
    const utt = evs.find((e) => e.type === "utterance");
    expect(utt).toMatchObject({ text: "turn off the lights", reason: "final" });
  });

  test("wake word alone, then nothing → timeout after idleAfterWakeMs", () => {
    const seg = new UtteranceSegmenter({ idleAfterWakeMs: 6000 });
    const evs = seg.push({ kind: "partial", text: "jarvis", at: 0 });
    expect(types(evs)).toEqual(["wake"]);
    expect((evs[0] as { inline: string }).inline).toBe("");
    expect(seg.tick(5900)).toEqual([]);
    expect(types(seg.tick(6000))).toEqual(["timeout"]);
    expect(seg.isCapturing).toBe(false);
  });

  test("hard cap at maxMs while the speaker keeps going", () => {
    const seg = new UtteranceSegmenter({ maxMs: 12_000, silenceMs: 1200 });
    seg.push({ kind: "partial", text: "jarvis tell me", at: 0 });
    let text = "jarvis tell me";
    let out: SegmenterEvent[] = [];
    for (let t = 500; t <= 12_500 && !out.some((e) => e.type === "utterance"); t += 500) {
      text += " and";
      out = seg.push({ kind: "partial", text, at: t });
    }
    const utt = out.find((e) => e.type === "utterance") as Extract<SegmenterEvent, { type: "utterance" }>;
    expect(utt.reason).toBe("max");
    expect(utt.text.startsWith("tell me and")).toBe(true);
  });

  test("'jarvis stop' and 'stop' mid-capture emit stop and abandon the capture", () => {
    const seg = new UtteranceSegmenter();
    expect(types(seg.push({ kind: "partial", text: "jarvis stop", at: 0 }))).toEqual(["wake", "hearing", "stop"]);
    expect(seg.isCapturing).toBe(false);
    const seg2 = new UtteranceSegmenter();
    seg2.push({ kind: "partial", text: "jarvis", at: 0 });
    const evs = seg2.push({ kind: "partial", text: "jarvis never mind", at: 400 });
    expect(types(evs)).toEqual(["hearing", "stop"]);
    expect(seg2.isCapturing).toBe(false);
  });

  test("a second summons mid-utterance restarts the capture", () => {
    const seg = new UtteranceSegmenter();
    seg.push({ kind: "partial", text: "jarvis what is", at: 0 });
    const evs = seg.push({ kind: "partial", text: "jarvis what is jarvis what time is it", at: 800 });
    expect(types(evs)).toContain("wake");
    expect(seg.current).toBe("what time is it");
    const done = seg.tick(800 + 1200);
    expect(done[0]).toMatchObject({ type: "utterance", text: "what time is it" });
  });

  test("recogniser session restart mid-capture: text carries over and continues", () => {
    const seg = new UtteranceSegmenter();
    seg.push({ kind: "partial", text: "jarvis remind me to", at: 0 });
    expect(seg.current).toBe("remind me to");
    seg.reset(); // helper restarted its 55 s session; cumulative text starts over
    const evs = seg.push({ kind: "partial", text: "call mum at six", at: 300 });
    expect(types(evs)).toEqual(["hearing"]);
    expect(seg.current).toBe("remind me to call mum at six");
    const done = seg.tick(300 + 1200);
    expect(done[0]).toMatchObject({ type: "utterance", text: "remind me to call mum at six" });
  });

  test("a shorter, different text while idle (new session) does not confuse the base", () => {
    const seg = new UtteranceSegmenter();
    seg.push({ kind: "partial", text: "some long unrelated sentence about the weather today", at: 0 });
    const evs = seg.push({ kind: "partial", text: "jarvis hello", at: 100 });
    expect(types(evs)).toEqual(["wake", "hearing"]);
    expect(seg.current).toBe("hello");
  });

  test("requireWakeWord=false (push-to-talk) captures from the first words", () => {
    const seg = new UtteranceSegmenter({ requireWakeWord: false });
    const evs = stream(seg, ["open", "safari"], 0, 100, true);
    expect(types(evs)[0]).toBe("wake");
    expect(evs.find((e) => e.type === "utterance")).toMatchObject({ text: "open safari" });
  });

  test("wake(at) begins capture without a wake word (barge-in) and the next words are the command", () => {
    const seg = new UtteranceSegmenter();
    seg.push({ kind: "partial", text: "jarvis is talking", at: 0 }); // would be heard from JARVIS' own voice...
    seg.cancel();
    expect(types(seg.wake(1000))).toEqual(["wake"]);
    seg.push({ kind: "partial", text: "jarvis is talking", at: 1000 }); // unchanged session text
    seg.push({ kind: "final", text: "jarvis is talking louder please", at: 1500 });
    // Only the words after the wake position count.
    expect(seg.isCapturing).toBe(false);
  });

  test("whitespace-only / empty utterance after wake is dropped by callers (text is trimmed)", () => {
    const seg = new UtteranceSegmenter();
    seg.push({ kind: "partial", text: "jarvis,", at: 0 });
    expect(seg.current).toBe("");
    expect(types(seg.tick(6000))).toEqual(["timeout"]);
  });
});
