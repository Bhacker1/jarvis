"use client";

// Speech in/out for the JARVIS page. Output prefers a British English voice
// ("Daniel" on macOS/iOS is the canonical JARVIS-adjacent voice); the user can
// override with settings `voice.voice`.

export function speechInputSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    ("webkitSpeechRecognition" in window || "SpeechRecognition" in window)
  );
}

export function speechOutputSupported(): boolean {
  return typeof window !== "undefined" && !!window.speechSynthesis;
}

let voicesCache: SpeechSynthesisVoice[] | null = null;

/** All voices, cached; the browser may populate the list asynchronously. */
export function listVoices(): SpeechSynthesisVoice[] {
  if (!speechOutputSupported()) return [];
  const v = window.speechSynthesis.getVoices();
  if (v.length) voicesCache = v;
  return voicesCache ?? v;
}

if (typeof window !== "undefined" && window.speechSynthesis) {
  try {
    window.speechSynthesis.onvoiceschanged = () => {
      voicesCache = window.speechSynthesis.getVoices();
    };
  } catch {
    /* ignore */
  }
}

/** Pick a voice: exact name match → en-GB preferring "Daniel" → any en-GB → default. */
export function pickVoice(preferredName?: string | null): SpeechSynthesisVoice | null {
  const voices = listVoices();
  if (!voices.length) return null;
  if (preferredName) {
    const exact = voices.find((v) => v.name.toLowerCase() === preferredName.toLowerCase());
    if (exact) return exact;
    const partial = voices.find((v) => v.name.toLowerCase().includes(preferredName.toLowerCase()));
    if (partial) return partial;
  }
  const gb = voices.filter((v) => /^en[-_]GB/i.test(v.lang));
  const daniel = gb.find((v) => /daniel/i.test(v.name));
  if (daniel) return daniel;
  const gbPremium = gb.find((v) => /premium|enhanced|natural|siri/i.test(v.name));
  if (gbPremium) return gbPremium;
  if (gb.length) return gb[0];
  return voices.find((v) => v.default) ?? voices[0] ?? null;
}

/** Strip markdown so the synthesiser does not read asterisks aloud. */
export function speakableText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " code block omitted. ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, "$1")
    .replace(/[*_#>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function speak(text: string, opts: { voice?: string | null; rate?: number } = {}) {
  if (!speechOutputSupported() || !text) return;
  const u = new SpeechSynthesisUtterance(speakableText(text));
  u.rate = opts.rate ?? 1.02;
  u.pitch = 0.95;
  const v = pickVoice(opts.voice);
  if (v) {
    u.voice = v;
    u.lang = v.lang;
  } else {
    u.lang = "en-GB";
  }
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(u);
}

export function stopSpeaking() {
  if (speechOutputSupported()) window.speechSynthesis.cancel();
}

export function isSpeaking(): boolean {
  return speechOutputSupported() && window.speechSynthesis.speaking;
}

export type Recognizer = { start: () => void; stop: () => void; abort?: () => void };

export function createRecognizer(
  onResult: (text: string, final: boolean) => void,
  onEnd: () => void,
  opts: { lang?: string; continuous?: boolean } = {},
): Recognizer | null {
  if (typeof window === "undefined") return null;
  const SR = (window as any).webkitSpeechRecognition || (window as any).SpeechRecognition;
  if (!SR) return null;
  const r = new SR();
  r.lang = opts.lang ?? "en-GB";
  r.interimResults = true;
  r.continuous = opts.continuous ?? false;
  r.onresult = (e: any) => {
    let t = "";
    for (let i = 0; i < e.results.length; i++) t += e.results[i][0].transcript;
    onResult(t, e.results[e.results.length - 1].isFinal);
  };
  r.onend = onEnd;
  r.onerror = onEnd;
  return r as Recognizer;
}
