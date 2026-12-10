// Boot preload decisions (bootPreloadPlan): which models startVoice() warms in the
// background. Pure — no models, no settings DB.
import { describe, expect, test } from "bun:test";
import { bootPreloadPlan } from "../index";

const off = { enabled: false, engine: "kokoro" as const };
const speech = { enabled: true, engine: "kokoro" as const };
const sayEngine = { enabled: true, engine: "say" as const };

describe("bootPreloadPlan", () => {
  test("local Kokoro speech always preloads Kokoro, cached or not (existing behaviour)", () => {
    expect(bootPreloadPlan(speech, { telegramVoiceReplies: "off", kokoroCached: false, whisperCached: false }).kokoro).toBe(true);
    expect(bootPreloadPlan(speech, { telegramVoiceReplies: "mirror", kokoroCached: true, whisperCached: false }).kokoro).toBe(true);
  });

  test("speech off: Kokoro preloads for Telegram voice replies only when cached and replies are on", () => {
    expect(bootPreloadPlan(off, { telegramVoiceReplies: "mirror", kokoroCached: true, whisperCached: false }).kokoro).toBe(true);
    expect(bootPreloadPlan(off, { telegramVoiceReplies: undefined, kokoroCached: true, whisperCached: false }).kokoro).toBe(true); // default "mirror"
    expect(bootPreloadPlan(off, { telegramVoiceReplies: "always", kokoroCached: true, whisperCached: false }).kokoro).toBe(true);
    expect(bootPreloadPlan(off, { telegramVoiceReplies: "mirror", kokoroCached: false, whisperCached: false }).kokoro).toBe(false); // no surprise download
    expect(bootPreloadPlan(off, { telegramVoiceReplies: "off", kokoroCached: true, whisperCached: false }).kokoro).toBe(false);
    expect(bootPreloadPlan(off, { telegramVoiceReplies: " OFF ", kokoroCached: true, whisperCached: false }).kokoro).toBe(false); // normalised
  });

  test("the `say` engine behaves like speech off for Kokoro", () => {
    expect(bootPreloadPlan(sayEngine, { telegramVoiceReplies: "mirror", kokoroCached: true, whisperCached: false }).kokoro).toBe(true);
    expect(bootPreloadPlan(sayEngine, { telegramVoiceReplies: "mirror", kokoroCached: false, whisperCached: false }).kokoro).toBe(false);
  });

  test("Whisper preloads exactly when cached, independent of every voice setting", () => {
    for (const s of [off, speech, sayEngine]) {
      for (const replies of ["off", "mirror"]) {
        expect(bootPreloadPlan(s, { telegramVoiceReplies: replies, kokoroCached: false, whisperCached: true }).whisper).toBe(true);
        expect(bootPreloadPlan(s, { telegramVoiceReplies: replies, kokoroCached: true, whisperCached: false }).whisper).toBe(false);
      }
    }
  });
});
