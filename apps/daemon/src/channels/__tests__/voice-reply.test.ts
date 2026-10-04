// voiceReplyFlag: the `voice` flag put on channel replies, per telegram.voiceReplies.
import { describe, expect, test } from "bun:test";
import { voiceReplyFlag } from "../voice-reply";

const settingOf = (v: unknown) => <T,>(_k: string, fallback: T): T => (v === undefined ? fallback : (v as T));
const spoken = { text: "[voice note, 7s] what's on today", attachments: [{ name: "voice:VF1", mediaType: "audio/ogg" }] };
const typed = { text: "what's on today" };

describe("voiceReplyFlag", () => {
  test("mirror (default): true only when the inbound was a voice note", () => {
    expect(voiceReplyFlag("telegram", spoken, settingOf(undefined))).toBe(true);
    expect(voiceReplyFlag("telegram", typed, settingOf(undefined))).toBe(false);
    expect(voiceReplyFlag("telegram", spoken, settingOf("mirror"))).toBe(true);
    // marker after a caption / reply prefix, or the attachment alone, both count
    expect(voiceReplyFlag("telegram", { text: '(replying to: "x")\n[voice note, 3s] yes' }, settingOf("mirror"))).toBe(true);
    expect(voiceReplyFlag("telegram", { text: "[voice]", attachments: [{ name: "voice:VF2", mediaType: "audio/ogg" }] }, settingOf("mirror"))).toBe(true);
    // an mp3 audio file is not a voice note
    expect(voiceReplyFlag("telegram", { text: "[audio, 61s] memo", attachments: [{ name: "memo.m4a", mediaType: "audio/mp4" }] }, settingOf("mirror"))).toBe(false);
  });

  test("off never, always every reply; unknown values fall back to mirror", () => {
    expect(voiceReplyFlag("telegram", spoken, settingOf("off"))).toBe(false);
    expect(voiceReplyFlag("telegram", typed, settingOf("always"))).toBe(true);
    expect(voiceReplyFlag("telegram", spoken, settingOf("sometimes"))).toBe(true);
    expect(voiceReplyFlag("telegram", typed, settingOf("sometimes"))).toBe(false);
  });

  test("other channels are untouched", () => {
    for (const ch of ["discord", "slack", "imessage", "web", "email"]) expect(voiceReplyFlag(ch, spoken, settingOf("always"))).toBeUndefined();
  });
});
