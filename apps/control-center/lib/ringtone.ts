"use client";

// Synthesised ring tone (Web Audio, no audio files). UK-style double ring:
// two sine tones (400 + 450 Hz) in a 0.4 s on / 0.2 s off / 0.4 s on / 2 s off
// cadence, looped until `stop()`.
//
// Autoplay policy: an AudioContext created without a user gesture may stay
// "suspended". `start()` reports whether sound is actually running so the UI
// can show "Tap to answer"; call `start()` again from a pointer event to retry.

export interface RingTone {
  /** Begin ringing. Resolves true when audio is audibly running. */
  start: () => Promise<boolean>;
  /** Stop and release the AudioContext. Idempotent. */
  stop: () => void;
  /** True while the cadence loop is scheduled. */
  running: () => boolean;
}

type Ctor = typeof AudioContext;

function getCtor(): Ctor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { AudioContext?: Ctor; webkitAudioContext?: Ctor };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

export function ringToneSupported(): boolean {
  return getCtor() !== null;
}

export function createRingTone(opts: { volume?: number } = {}): RingTone {
  const volume = Math.min(1, Math.max(0, opts.volume ?? 0.18));
  let ctx: AudioContext | null = null;
  let master: GainNode | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let active = false;
  let oscillators: OscillatorNode[] = [];

  function burst(at: number, dur: number) {
    if (!ctx || !master) return;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(1, at + 0.015);
    g.gain.setValueAtTime(1, at + dur - 0.02);
    g.gain.linearRampToValueAtTime(0, at + dur);
    g.connect(master);
    for (const f of [400, 450]) {
      const o = ctx.createOscillator();
      o.type = "sine";
      o.frequency.value = f;
      o.connect(g);
      o.start(at);
      o.stop(at + dur + 0.01);
      oscillators.push(o);
      o.onended = () => {
        oscillators = oscillators.filter((x) => x !== o);
        try {
          o.disconnect();
        } catch {
          /* ignore */
        }
      };
    }
  }

  function cycle() {
    if (!active || !ctx) return;
    const t = ctx.currentTime + 0.02;
    burst(t, 0.4);
    burst(t + 0.6, 0.4);
    timer = setTimeout(cycle, 3000);
  }

  async function start(): Promise<boolean> {
    const Ctor = getCtor();
    if (!Ctor) return false;
    if (!ctx) {
      try {
        ctx = new Ctor();
        master = ctx.createGain();
        master.gain.value = volume;
        master.connect(ctx.destination);
      } catch {
        ctx = null;
        master = null;
        return false;
      }
    }
    const c = ctx;
    if (c.state !== "running") {
      try {
        await c.resume();
      } catch {
        /* still suspended */
      }
    }
    // stop() may have run while we awaited (tap → Answer in quick succession).
    if (ctx !== c) return false;
    const running = c.state === "running";
    if (running && !active) {
      active = true;
      cycle();
    }
    return running;
  }

  function stop() {
    active = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const o of oscillators) {
      try {
        o.stop();
        o.disconnect();
      } catch {
        /* ignore */
      }
    }
    oscillators = [];
    if (ctx) {
      const c = ctx;
      ctx = null;
      master = null;
      try {
        void c.close();
      } catch {
        /* ignore */
      }
    }
  }

  return { start, stop, running: () => active };
}
