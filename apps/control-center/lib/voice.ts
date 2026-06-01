"use client";

export function speechInputSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    ("webkitSpeechRecognition" in window || "SpeechRecognition" in window)
  );
}

export function speak(text: string) {
  if (typeof window === "undefined" || !window.speechSynthesis || !text) return;
  const u = new SpeechSynthesisUtterance(text.replace(/[#*`>_]/g, ""));
  u.rate = 1.05;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(u);
}

export function stopSpeaking() {
  if (typeof window !== "undefined" && window.speechSynthesis) window.speechSynthesis.cancel();
}

type Recognizer = { start: () => void; stop: () => void };

export function createRecognizer(
  onResult: (text: string, final: boolean) => void,
  onEnd: () => void,
): Recognizer | null {
  if (typeof window === "undefined") return null;
  const SR = (window as any).webkitSpeechRecognition || (window as any).SpeechRecognition;
  if (!SR) return null;
  const r = new SR();
  r.lang = "en-US";
  r.interimResults = true;
  r.continuous = false;
  r.onresult = (e: any) => {
    let t = "";
    for (let i = 0; i < e.results.length; i++) t += e.results[i][0].transcript;
    onResult(t, e.results[e.results.length - 1].isFinal);
  };
  r.onend = onEnd;
  r.onerror = onEnd;
  return r as Recognizer;
}
