// The ears runtime against a fake Swift helper: wake → chime → capture → inbound →
// speak → listening; stop phrase; pause while speaking + barge-in; settings-driven
// start/stop; crash restart; Linux unsupported; the 3 s mic test.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { PresenceState } from "@jarvis/shared";
import * as client from "../../db/client";
import * as repo from "../../db/repo";
import { PRESENCE_DEFAULTS } from "@jarvis/shared";
import {
  TEST_LINE,
  _resetPresenceForTests,
  _runtimeForTests,
  _setEarsDepsForTests,
  applyPresenceSettings,
  getPresenceStatus,
  isEarsRunning,
  presenceState,
  readPresenceSettings,
  runPresenceTest,
  startEars,
  startPresence,
  stopEars,
  stopPresence,
  type HelperChild,
} from "../ears";

client.ensureSchema();

class FakeChild implements HelperChild {
  private queue: Uint8Array[] = [];
  private waiter: (() => void) | null = null;
  private closed = false;
  readonly written: string[] = [];
  readonly exited: Promise<number>;
  private exitResolve!: (c: number) => void;
  pid = 4242;
  readonly stdout: AsyncIterable<Uint8Array>;
  readonly args: string[];

  constructor(args: string[]) {
    this.args = args;
    this.exited = new Promise((r) => (this.exitResolve = r));
    const self = this;
    this.stdout = {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<Uint8Array>> {
            while (!self.queue.length && !self.closed) await new Promise<void>((r) => (self.waiter = r));
            if (self.queue.length) return { value: self.queue.shift()!, done: false };
            return { value: undefined as unknown as Uint8Array, done: true };
          },
        };
      },
    };
  }
  emit(obj: Record<string, unknown>) {
    this.queue.push(new TextEncoder().encode(JSON.stringify(obj) + "\n"));
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }
  write(line: string) {
    this.written.push(line.trim());
    if (line.includes('"quit"')) this.close(0);
  }
  kill() {
    this.close(0);
  }
  close(code: number) {
    if (this.closed) return;
    this.closed = true;
    const w = this.waiter;
    this.waiter = null;
    w?.();
    this.exitResolve(code);
  }
}

const flush = (ms = 8) => new Promise((r) => setTimeout(r, ms));

/** Emit `n` level samples `stepMs` apart on the fake clock, letting the pump stamp each one. */
async function levels(c: FakeChild, rms: number, n: number, stepMs = 50) {
  for (let i = 0; i < n; i++) {
    clock += stepMs;
    c.emit({ type: "level", rms });
    await flush(1);
  }
}

let clock = 1_000_000;
let children: FakeChild[] = [];
let spoken: string[] = [];
let chimes: string[] = [];
let inbound: string[] = [];
let states: PresenceState["state"][] = [];
let stops = 0;
let cancels = 0;
let compiles = 0;
let speakingFn: ((v: boolean) => void) | null = null;
let reply = "The time is six, sir.";

function installDeps() {
  _setEarsDepsForTests({
    now: () => clock,
    spawnHelper: (_bin, args) => {
      const c = new FakeChild(args);
      children.push(c);
      return c;
    },
    compile: async () => {
      compiles++;
      return { ok: true, ms: 1 };
    },
    speak: async (t) => {
      spoken.push(t);
      speakingFn?.(true);
      await flush(2);
      speakingFn?.(false);
    },
    stopSpeaking: () => {
      stops++;
      speakingFn?.(false); // the real queue reports "not speaking" once aborted
      return 1;
    },
    playChime: async (k) => {
      chimes.push(k);
    },
    handleInbound: async (t) => {
      inbound.push(t);
      return reply;
    },
    cancelActiveTurn: async () => {
      cancels++;
      return true;
    },
    subscribeSpeaking: (fn) => {
      speakingFn = fn;
      return () => {
        speakingFn = null;
      };
    },
    broadcast: (s) => {
      states.push(s.state);
    },
    warmAcks: async () => 0,
  });
}

const prevOverride = process.env.JARVIS_PLATFORM_OVERRIDE;

beforeAll(() => {
  delete process.env.JARVIS_PLATFORM_OVERRIDE;
});
afterAll(() => {
  if (prevOverride !== undefined) process.env.JARVIS_PLATFORM_OVERRIDE = prevOverride;
  _setEarsDepsForTests(null);
});

beforeEach(() => {
  _resetPresenceForTests();
  for (const [k, v] of Object.entries(PRESENCE_DEFAULTS)) repo.setSetting(`presence.${k}`, v);
  children = [];
  spoken = [];
  chimes = [];
  inbound = [];
  states = [];
  stops = 0;
  cancels = 0;
  compiles = 0;
  speakingFn = null;
  reply = "The time is six, sir.";
  installDeps();
});
afterEach(async () => {
  await stopEars("test");
  _resetPresenceForTests();
});

/** Boot a listening runtime: helper spawned, permissions granted, ready. */
async function listening(): Promise<FakeChild> {
  expect(await startEars()).toBe(true);
  const c = children[0]!;
  c.emit({ type: "hello", version: 1, pid: 4242 });
  c.emit({ type: "status", mic: "granted", speech: "granted", onDevice: true, locale: "en-US" });
  c.emit({ type: "session", event: "start", reason: "start", onDevice: true });
  c.emit({ type: "ready" });
  await flush();
  return c;
}

describe("ears runtime", () => {
  test("startEars compiles the helper, spawns it, and reports listening + permissions", async () => {
    const c = await listening();
    expect(compiles).toBe(1);
    expect(c.args).toContain("--level-ms");
    expect(isEarsRunning()).toBe(true);
    const st = getPresenceStatus();
    expect(st.running).toBe(true);
    expect(st.state.state).toBe("listening");
    expect(st.permissions).toEqual({ microphone: "granted", speech: "granted", onDevice: true });
    expect(st.supported).toBe(true);
    expect(states).toEqual(["starting", "listening"]);
    // Nothing to fix → no instructions except the "turn on" hint (presence.enabled is false in this test DB).
    expect(st.instructions.join(" ")).toContain('Listen on this Mac');
  });

  test("wake word → chime + capturing; final transcript → agent turn → spoken reply → listening", async () => {
    const c = await listening();
    c.emit({ type: "partial", text: "hey jarvis" });
    await flush();
    expect(chimes).toEqual(["wake"]);
    expect(presenceState().state).toBe("capturing");
    c.emit({ type: "partial", text: "hey jarvis what time" });
    await flush();
    expect(presenceState().heard).toBe("what time");
    c.emit({ type: "final", text: "hey jarvis what time is it" });
    await flush(20);
    expect(inbound).toEqual(["what time is it"]);
    expect(spoken).toEqual(["The time is six, sir."]);
    expect(presenceState().lastUtterance).toBe("what time is it");
    expect(presenceState().state).toBe("listening");
    expect(states).toContain("thinking");
    expect(states).toContain("speaking");
    // While the reply was spoken the helper was paused, then resumed.
    expect(c.written).toContain('{"cmd":"pause"}');
    expect(c.written).toContain('{"cmd":"resume"}');
  });

  test("silence ends the utterance (segmenter clock via tick)", async () => {
    const c = await listening();
    c.emit({ type: "partial", text: "jarvis lights off" });
    await flush();
    expect(presenceState().state).toBe("capturing");
    clock += 1300; // > 1.2 s of no transcript change
    await flush(160); // one TICK_MS (120 ms) elapses
    expect(inbound).toEqual(["lights off"]);
  });

  test("'jarvis, stop' cancels the running turn and stops speech", async () => {
    const c = await listening();
    c.emit({ type: "partial", text: "jarvis stop" });
    await flush(20);
    expect(cancels).toBe(1);
    expect(stops).toBeGreaterThanOrEqual(1);
    expect(chimes).toEqual(["wake", "stop"]);
    expect(inbound).toEqual([]);
    expect(presenceState().state).toBe("listening");
  });

  test("the ears pause while JARVIS speaks; a louder onset barges in and the next words are the command", async () => {
    const c = await listening();
    speakingFn!(true);
    await flush();
    expect(c.written.at(-1)).toBe('{"cmd":"pause"}');
    expect(presenceState().state).toBe("speaking");
    // Transcripts while muted are ignored (that's JARVIS's own voice).
    c.emit({ type: "partial", text: "jarvis the time is six" });
    await flush();
    expect(presenceState().state).toBe("speaking");
    // JARVIS's own voice at the mic during the grace window, then steady.
    await levels(c, 0.08, 12);
    expect(stops).toBe(0);
    // The owner talks over it: much louder, sustained > 150 ms.
    await levels(c, 0.6, 6);
    expect(stops).toBe(1);
    expect(cancels).toBe(0); // bargeInCancels defaults to false
    expect(c.written.at(-1)).toBe('{"cmd":"resume"}');
    expect(presenceState().state).toBe("capturing");
    // The helper starts a fresh session after resume; the next words are the command — no wake word needed.
    c.emit({ type: "session", event: "restart", reason: "resume" });
    c.emit({ type: "final", text: "turn off the lights" });
    await flush(20);
    expect(inbound).toEqual(["turn off the lights"]);
  });

  test("bargeInCancels=true also cancels the agent turn", async () => {
    await applyPresenceSettings({ bargeInCancels: true });
    const c = await listening();
    speakingFn!(true);
    await flush();
    await levels(c, 0.05, 12);
    await levels(c, 0.7, 6);
    expect(stops).toBe(1);
    expect(cancels).toBe(1);
  });

  test("settings: enabling starts the ears after boot, disabling quits the helper, wake word swaps the segmenter", async () => {
    await startPresence(); // presence.enabled defaults to false → nothing started
    expect(isEarsRunning()).toBe(false);
    expect(readPresenceSettings()).toMatchObject({ enabled: false, wakeWord: "jarvis", chime: true, bargeInCancels: false });
    const s = await applyPresenceSettings({ enabled: true, wakeWord: "computer", chime: false });
    expect(s).toMatchObject({ enabled: true, wakeWord: "computer", chime: false });
    await flush();
    expect(isEarsRunning()).toBe(true);
    const c = children[0]!;
    c.emit({ type: "status", mic: "granted", speech: "granted", onDevice: true });
    c.emit({ type: "ready" });
    c.emit({ type: "final", text: "computer what day is it" });
    await flush(20);
    expect(inbound).toEqual(["what day is it"]);
    expect(chimes).toEqual([]); // chime off
    await applyPresenceSettings({ wakeWord: "friday" });
    expect(_runtimeForTests()).not.toBeNull();
    c.emit({ type: "final", text: "computer hello" });
    c.emit({ type: "final", text: "friday hello" });
    await flush(20);
    expect(inbound).toEqual(["what day is it", "hello"]);
    await applyPresenceSettings({ enabled: false });
    expect(isEarsRunning()).toBe(false);
    expect(c.written).toContain('{"cmd":"quit"}');
    expect(presenceState().state).toBe("off");
    await stopPresence();
  });

  test("a crashed helper is restarted with backoff; a permission denial is not retried", async () => {
    const c = await listening();
    c.close(1);
    await flush(1100); // first backoff step is 1000 ms
    expect(children.length).toBe(2);
    expect(isEarsRunning()).toBe(true);
    const c2 = children[1]!;
    c2.emit({ type: "status", mic: "denied", speech: "granted", onDevice: true });
    c2.emit({ type: "error", code: "permission", message: "permissions missing: Microphone (denied)" });
    c2.close(2);
    await flush(30);
    expect(isEarsRunning()).toBe(false);
    const st = getPresenceStatus();
    expect(st.permissions.microphone).toBe("denied");
    expect(st.instructions.some((i) => /Privacy & Security → Microphone/.test(i))).toBe(true);
    expect(st.error).toMatch(/permission/i);
  });

  test("Linux (JARVIS_PLATFORM_OVERRIDE=linux): unsupported, explained, never spawns", async () => {
    process.env.JARVIS_PLATFORM_OVERRIDE = "linux";
    try {
      expect(await startEars()).toBe(false);
      expect(children).toEqual([]);
      const st = getPresenceStatus();
      expect(st.supported).toBe(false);
      expect(st.platform).toBe("linux");
      expect(st.instructions[0]).toMatch(/Mac only/);
      const t = await runPresenceTest();
      expect(t.ok).toBe(false);
      expect(spoken).toEqual([]);
    } finally {
      delete process.env.JARVIS_PLATFORM_OVERRIDE;
    }
  });

  test("runPresenceTest speaks 'Listening, sir.' and samples the live mic for the window", async () => {
    const c = await listening();
    const p = runPresenceTest();
    await flush(30);
    expect(spoken).toEqual([TEST_LINE]);
    // Quiet, then a burst of speech during the window.
    await levels(c, 0.005, 10, 100);
    await levels(c, 0.3, 5, 100);
    c.emit({ type: "partial", text: "testing one two" });
    const r = await p;
    expect(r.ok).toBe(true);
    expect(r.spoke).toBe(true);
    expect(r.levels.length).toBe(15);
    expect(r.peak).toBeCloseTo(0.3, 3);
    expect(r.heardSpeech).toBe(true);
    expect(r.transcript).toBe("testing one two");
    expect(r.detail).toMatch(/heard speech/);
  }, 8000);
});
