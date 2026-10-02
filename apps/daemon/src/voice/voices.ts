// Kokoro-82M v1.0 English voices (ids match the .bin files bundled with kokoro-js).
// British voices first: JARVIS speaks with a British register (bm_fable default).

export interface VoiceInfo {
  id: string;
  label: string;
  lang: "en-GB" | "en-US";
  gender: "m" | "f";
}

export const DEFAULT_KOKORO_VOICE = "bm_fable";
export const DEFAULT_SPEED = 0.95;
export const SPEED_MIN = 0.5;
export const SPEED_MAX = 1.5;

const def = (id: string, name: string, lang: VoiceInfo["lang"], gender: VoiceInfo["gender"]): VoiceInfo => ({
  id,
  label: `${name} (${lang === "en-GB" ? "British" : "American"} ${gender === "m" ? "male" : "female"})`,
  lang,
  gender,
});

export const KOKORO_VOICES: readonly VoiceInfo[] = [
  // British (preferred order: closest to the JARVIS register first)
  def("bm_fable", "Fable", "en-GB", "m"),
  def("bm_george", "George", "en-GB", "m"),
  def("bm_lewis", "Lewis", "en-GB", "m"),
  def("bm_daniel", "Daniel", "en-GB", "m"),
  def("bf_emma", "Emma", "en-GB", "f"),
  def("bf_isabella", "Isabella", "en-GB", "f"),
  def("bf_alice", "Alice", "en-GB", "f"),
  def("bf_lily", "Lily", "en-GB", "f"),
  // American
  def("am_fenrir", "Fenrir", "en-US", "m"),
  def("am_michael", "Michael", "en-US", "m"),
  def("am_puck", "Puck", "en-US", "m"),
  def("am_adam", "Adam", "en-US", "m"),
  def("am_echo", "Echo", "en-US", "m"),
  def("am_eric", "Eric", "en-US", "m"),
  def("am_liam", "Liam", "en-US", "m"),
  def("am_onyx", "Onyx", "en-US", "m"),
  def("am_santa", "Santa", "en-US", "m"),
  def("af_heart", "Heart", "en-US", "f"),
  def("af_bella", "Bella", "en-US", "f"),
  def("af_nicole", "Nicole", "en-US", "f"),
  def("af_aoede", "Aoede", "en-US", "f"),
  def("af_kore", "Kore", "en-US", "f"),
  def("af_sarah", "Sarah", "en-US", "f"),
  def("af_alloy", "Alloy", "en-US", "f"),
  def("af_nova", "Nova", "en-US", "f"),
  def("af_sky", "Sky", "en-US", "f"),
  def("af_jessica", "Jessica", "en-US", "f"),
  def("af_river", "River", "en-US", "f"),
];

export const isKokoroVoice = (id: unknown): id is string => typeof id === "string" && KOKORO_VOICES.some((v) => v.id === id);

export function clampSpeed(speed: unknown, fallback = DEFAULT_SPEED): number {
  const n = typeof speed === "number" ? speed : Number(speed);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, n));
}
