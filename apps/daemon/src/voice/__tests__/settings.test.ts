import { describe, expect, test } from "bun:test";
import { MK2_SETTING_DEFAULTS, SettingsUpdate } from "../../server/routes/settings";

describe("voice settings validation", () => {
  test("defaults: kokoro / bm_fable / 0.95", () => {
    expect(MK2_SETTING_DEFAULTS["voice.engine"]).toBe("kokoro");
    expect(MK2_SETTING_DEFAULTS["voice.kokoroVoice"]).toBe("bm_fable");
    expect(MK2_SETTING_DEFAULTS["voice.speed"]).toBe(0.95);
    expect(MK2_SETTING_DEFAULTS["voice.voice"]).toBe("Daniel");
  });

  test("speech-to-text: whisper-base.en by default, Telegram transcription on", () => {
    expect(MK2_SETTING_DEFAULTS["voice.sttModel"]).toBe("onnx-community/whisper-base.en");
    expect(MK2_SETTING_DEFAULTS["telegram.transcribeVoice"]).toBe(true);
    expect(SettingsUpdate.safeParse({ voice: { sttModel: "onnx-community/whisper-small.en" } }).success).toBe(true);
    expect(SettingsUpdate.safeParse({ voice: { sttModel: "whisper-small" } }).success).toBe(false); // needs owner/name
    expect(SettingsUpdate.safeParse({ voice: { sttModel: "onnx-community/../etc" } }).success).toBe(false);
    expect(SettingsUpdate.safeParse({ telegram: { transcribeVoice: false } }).success).toBe(true);
    expect(SettingsUpdate.safeParse({ telegram: { transcribeVoice: "yes" } }).success).toBe(false);
  });

  test("telegram.voiceReplies: mirror by default; off/mirror/always only", () => {
    expect(MK2_SETTING_DEFAULTS["telegram.voiceReplies"]).toBe("mirror");
    for (const v of ["off", "mirror", "always"]) expect(SettingsUpdate.safeParse({ telegram: { voiceReplies: v } }).success).toBe(true);
    expect(SettingsUpdate.safeParse({ telegram: { voiceReplies: "sometimes" } }).success).toBe(false);
    expect(SettingsUpdate.safeParse({ telegram: { voiceReplies: true } }).success).toBe(false);
    expect(SettingsUpdate.safeParse({ telegram: { voiceReplies: "Always" } }).success).toBe(false);
  });

  test("telegram.voiceOnly: off by default; boolean only", () => {
    expect(MK2_SETTING_DEFAULTS["telegram.voiceOnly"]).toBe(false);
    expect(SettingsUpdate.safeParse({ telegram: { voiceOnly: true } }).success).toBe(true);
    expect(SettingsUpdate.safeParse({ telegram: { voiceOnly: "yes" } }).success).toBe(false);
  });

  test("accepts speed within 0.5–1.5 and rejects outside", () => {
    expect(SettingsUpdate.safeParse({ voice: { speed: 0.5 } }).success).toBe(true);
    expect(SettingsUpdate.safeParse({ voice: { speed: 1.5 } }).success).toBe(true);
    expect(SettingsUpdate.safeParse({ voice: { speed: 0.95 } }).success).toBe(true);
    expect(SettingsUpdate.safeParse({ voice: { speed: 0.49 } }).success).toBe(false);
    expect(SettingsUpdate.safeParse({ voice: { speed: 1.51 } }).success).toBe(false);
    expect(SettingsUpdate.safeParse({ voice: { speed: "1" } }).success).toBe(false);
  });

  test("engine enum + kokoro voice ids", () => {
    expect(SettingsUpdate.safeParse({ voice: { engine: "kokoro" } }).success).toBe(true);
    expect(SettingsUpdate.safeParse({ voice: { engine: "say" } }).success).toBe(true);
    expect(SettingsUpdate.safeParse({ voice: { engine: "espeak" } }).success).toBe(false);
    expect(SettingsUpdate.safeParse({ voice: { kokoroVoice: "bm_george" } }).success).toBe(true);
    expect(SettingsUpdate.safeParse({ voice: { kokoroVoice: "Daniel" } }).success).toBe(false);
    // legacy keys still accepted
    expect(SettingsUpdate.safeParse({ voice: { enabled: true, voice: "Daniel" } }).success).toBe(true);
  });
});
