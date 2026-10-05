// TelegramChannel startup watchdog: grammy's bot.start() retries its setup (getMe +
// deleteWebhook) with a backoff that grows to 20 minutes, so a Bot started while Telegram is
// unreachable can stay silent long after the network returns. The channel now restarts the
// poller with a fresh Bot when onStart has not fired within 60 s, reports "starting" rather
// than "polling" meanwhile, and recovers from non-401 polling deaths on its own.
// grammy is mocked (bun's mock.module) with a Bot whose start() either fires onStart at
// once, never, or rejects; fake timers drive the clock. No network.
import { afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";

type Plan = "immediate" | "hang" | { die: string };

class FakeBot {
  static instances: FakeBot[] = [];
  /** Behaviour for each successive Bot (last entry repeats). */
  static plan: Plan[] = ["immediate"];
  static reset(plan: Plan[]) {
    FakeBot.instances = [];
    FakeBot.plan = plan;
  }
  readonly api = { sendChatAction: async () => true };
  stopped = 0;
  inited = false;
  private release: (() => void) | null = null;
  constructor(public readonly token: string) {
    FakeBot.instances.push(this);
  }
  catch() {}
  on() {}
  isInited() {
    return this.inited;
  }
  start(opts: { onStart?: (me: { username: string }) => unknown }): Promise<void> {
    const plan = FakeBot.plan[Math.min(FakeBot.instances.indexOf(this), FakeBot.plan.length - 1)]!;
    if (typeof plan === "object") return Promise.reject(new Error(plan.die));
    const p = new Promise<void>((res) => (this.release = res));
    if (plan === "immediate") {
      this.inited = true;
      void opts.onStart?.({ username: "jarvis_bot" });
    }
    return p;
  }
  async stop(): Promise<void> {
    this.stopped++;
    this.release?.();
  }
}

mock.module("grammy", () => ({ Bot: FakeBot }));

const { makeTestCtx } = await import("../../_util/sys-test-ctx");
const { TelegramChannel } = await import("../telegram");

const token = "123456:SECRET-TOKEN";
/** Let the async restart chain (stop → start) settle; everything in it is microtask-only with the fake Bot. */
async function flush() {
  for (let i = 0; i < 25; i++) await Promise.resolve();
}

function setup(plan: Plan[]) {
  FakeBot.reset(plan);
  const t = makeTestCtx({ secrets: { "telegram.botToken": token } });
  const tg = new TelegramChannel();
  return { tg, ctx: t.connectorCtx, logs: t.logs };
}

describe("TelegramChannel startup watchdog", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test("onStart fires → status says polling and nothing is restarted", async () => {
    const { tg, ctx, logs } = setup(["immediate"]);
    await tg.start(ctx, () => {});
    expect(tg.status(ctx)).toEqual({ state: "ready", detail: expect.stringContaining("Token present; polling;") });
    jest.advanceTimersByTime(5 * 60_000);
    await flush();
    expect(FakeBot.instances).toHaveLength(1);
    expect(FakeBot.instances[0]!.stopped).toBe(0);
    expect(logs.some((l) => /restarting poller/.test(l.msg))).toBe(false);
    await tg.stop();
    expect(FakeBot.instances[0]!.stopped).toBe(1);
  });

  test("onStart never fires → status says starting, then after 60 s the Bot is stopped and a fresh one started", async () => {
    const { tg, ctx, logs } = setup(["hang", "immediate"]);
    await tg.start(ctx, () => {});
    expect(tg.status(ctx).detail).toContain("starting (waiting for Telegram, 0 s)");
    jest.advanceTimersByTime(20_000);
    expect(tg.status(ctx).detail).toContain("starting (waiting for Telegram, 20 s)");
    expect(FakeBot.instances).toHaveLength(1);
    jest.advanceTimersByTime(25_000); // 45 s: not yet
    await flush();
    expect(FakeBot.instances).toHaveLength(1);
    expect(FakeBot.instances[0]!.stopped).toBe(0);
    jest.advanceTimersByTime(15_000); // 60 s
    await flush();
    expect(FakeBot.instances[0]!.stopped).toBe(1);
    expect(FakeBot.instances).toHaveLength(2);
    expect(logs.some((l) => l.level === "warn" && l.msg === "telegram: polling did not start within 60 s (Telegram unreachable); restarting poller")).toBe(true);
    // The second Bot came up at once → polling, and no further restarts.
    expect(tg.status(ctx).detail).toContain("Token present; polling;");
    jest.advanceTimersByTime(10 * 60_000);
    await flush();
    expect(FakeBot.instances).toHaveLength(2);
    expect(FakeBot.instances[1]!.stopped).toBe(0);
    await tg.stop();
  });

  test("Telegram stays unreachable → keeps restarting, at most once per 60 s", async () => {
    const { tg, ctx } = setup(["hang"]);
    await tg.start(ctx, () => {});
    for (let i = 1; i <= 4; i++) {
      jest.advanceTimersByTime(60_000);
      await flush();
      expect(FakeBot.instances).toHaveLength(i + 1);
    }
    expect(FakeBot.instances.slice(0, 4).every((b) => b.stopped === 1)).toBe(true);
    expect(tg.status(ctx).state).toBe("ready");
    await tg.stop();
    expect(FakeBot.instances[4]!.stopped).toBe(1);
  });

  test("stop() clears the watchdog → no restart afterwards", async () => {
    const { tg, ctx, logs } = setup(["hang"]);
    await tg.start(ctx, () => {});
    jest.advanceTimersByTime(30_000);
    await tg.stop();
    expect(FakeBot.instances[0]!.stopped).toBe(1);
    jest.advanceTimersByTime(10 * 60_000);
    await flush();
    expect(FakeBot.instances).toHaveLength(1);
    expect(logs.some((l) => /restarting poller/.test(l.msg))).toBe(false);
    expect(tg.status(ctx).detail).toContain("not started");
  });

  test("non-401 polling death → status error, then a restart after 15 s", async () => {
    const { tg, ctx, logs } = setup([{ die: "Network request for 'getUpdates' failed!" }, "immediate"]);
    await tg.start(ctx, () => {});
    await flush();
    expect(tg.status(ctx)).toEqual({ state: "error", detail: "Telegram polling stopped: Network request for 'getUpdates' failed!" });
    jest.advanceTimersByTime(14_000);
    await flush();
    expect(FakeBot.instances).toHaveLength(1);
    jest.advanceTimersByTime(1_000);
    await flush();
    expect(FakeBot.instances).toHaveLength(2);
    expect(tg.status(ctx).detail).toContain("Token present; polling;");
    expect(logs.some((l) => /restarting poller after 15 s/.test(l.msg))).toBe(true);
    await tg.stop();
  });

  test("401 polling death is terminal → no restart", async () => {
    const { tg, ctx, logs } = setup([{ die: "Call to 'getMe' failed! (401: Unauthorized)" }]);
    await tg.start(ctx, () => {});
    await flush();
    expect(tg.status(ctx).state).toBe("error");
    jest.advanceTimersByTime(10 * 60_000);
    await flush();
    expect(FakeBot.instances).toHaveLength(1);
    expect(tg.status(ctx)).toEqual({ state: "error", detail: "Telegram polling stopped: Call to 'getMe' failed! (401: Unauthorized)" });
    expect(logs.some((l) => /token rejected by Telegram \(401\)/.test(l.msg))).toBe(true);
    await tg.stop();
  });
});
