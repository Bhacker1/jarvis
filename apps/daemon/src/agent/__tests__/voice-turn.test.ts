// Fast voice turn: a spoken Telegram message gets one tool-less pass on the fast model;
// when it cannot answer, a spoken acknowledgement goes out and the same message runs as
// the normal full turn. Pure helpers first, then the glue through agent.handleInbound.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import { client, repo, mk2 } from "../../connectors/__tests__/_fixtures";
import type { Connector, InboundMessage, ProviderTurnRequest, ScriptEntry } from "@jarvis/core";
import type { VoiceTurnInfo, VoiceTurnStage, VoiceTurnTrace } from "../../voice/latency";

const { MockProvider } = await import("@jarvis/core");
const connectors = await import("../../connectors");
const agent = await import("../index");
const vt = await import("../voice-turn");

const SETTINGS = ["agent.model", "agent.fastModel", "agent.effort", "timezone", "persona.address", vt.VOICE_TURN_MODEL_KEY, vt.VOICE_TURN_EFFORT_KEY];
const MAIN = "test-main-model";
const FAST = "test-fast-model";
const TG = "telegram";
const SPOKEN = "[voice note, 5s] What's a good name for a golden retriever puppy?";
const ran: string[] = [];

const probe: Connector = {
  id: "voiceprobe",
  name: "Voice probe",
  category: "web",
  description: "voice-turn test connector",
  requirements: [],
  status: () => ({ state: "ready" }),
  tools: () => [
    {
      name: "voice_probe",
      description: "probe tool",
      inputSchema: z.object({}),
      risk: "read",
      run: async () => {
        ran.push("voice_probe");
        return { content: [{ type: "text", text: "probe ran" }] };
      },
    },
  ],
};

beforeAll(async () => {
  await connectors.startConnectors({ packageConnectors: [probe], siblingModules: false, mcp: false, statusRefreshMs: 0 });
  repo.setSetting("agent.model", MAIN);
  repo.setSetting("agent.fastModel", FAST);
  repo.setSetting("agent.effort", "high");
  repo.setSetting("timezone", "UTC");
  repo.setSetting("persona.address", "sir");
});
afterEach(() => {
  agent._setVoiceFastBudgetForTests(null);
  repo.deleteSetting(vt.VOICE_TURN_MODEL_KEY);
  repo.deleteSetting(vt.VOICE_TURN_EFFORT_KEY);
});
afterAll(async () => {
  agent.setProviderForTests(null);
  agent._setVoiceFastBudgetForTests(null);
  await connectors.stopConnectors();
  // Test files share one process + in-memory DB: leave nothing behind for later files.
  client.sqlite.exec("DELETE FROM tool_calls; DELETE FROM messages; DELETE FROM conversations; DELETE FROM job_events;");
  try {
    client.sqlite.exec("DELETE FROM approvals;");
  } catch {
    /* table name differs: the approval was resolved anyway */
  }
  // Deleted, not nulled: later files read e.g. agent.model with their own fallback.
  for (const k of [...SETTINGS, `channels.active.${TG}`]) repo.deleteSetting(k);
  client.sqlite.exec("DELETE FROM settings WHERE key LIKE 'conversation.%';");
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

type CompleteOpts = Parameters<InstanceType<typeof MockProvider>["complete"]>[0];

function useProvider(o: { script?: ScriptEntry[]; complete?: (opts: CompleteOpts) => Promise<{ text: string }>; id?: string } = {}) {
  const p = new MockProvider({ script: o.script ?? [{ text: "Full turn reply." }] });
  if (o.complete) {
    const impl = o.complete;
    p.complete = async (opts) => {
      p.completeCalls.push(opts);
      return impl(opts);
    };
  }
  if (o.id) (p as unknown as { id: string }).id = o.id;
  agent.setProviderForTests(p);
  return p;
}

function answer(text: string) {
  return async () => ({ text });
}

function freshConversation(): string {
  const c = mk2.createConversation({ title: null, channelOrigin: TG });
  agent.setActiveConversation(TG, c.id);
  return c.id;
}

function spoken(text = SPOKEN, raw: unknown = { voice: { transcribed: true } }): InboundMessage {
  return { channel: TG, senderId: "4242", text, attachments: [{ name: "voice:abc", mediaType: "audio/ogg" }], raw } as InboundMessage;
}

function recordingTrace() {
  const marks: VoiceTurnStage[] = [];
  const info: Partial<VoiceTurnInfo> = {};
  let toolCalls = 0;
  const trace: VoiceTurnTrace = {
    id: "trace-test",
    mark: (stage) => {
      if (!marks.includes(stage)) marks.push(stage);
    },
    set: (i) => Object.assign(info, i),
    addToolCalls: (n = 1) => {
      toolCalls += n;
    },
    finish: () => {
      throw new Error("not used");
    },
  };
  return { trace, marks, info, toolCalls: () => toolCalls };
}

function hooks(extra: { trace?: VoiceTurnTrace } = {}) {
  const interim: string[] = [];
  return { interim, hooks: { spoken: true, interim: (t: string) => void interim.push(t), ...extra } };
}

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b && typeof b === "object" && (b as { type?: string }).type === "text" ? String((b as { text?: unknown }).text ?? "") : "")).join("\n");
}

/** Everything the model saw in a stream request: system blocks + the last user message. */
function requestText(req: ProviderTurnRequest): { system: string; last: string } {
  const last = req.messages[req.messages.length - 1];
  return { system: req.system.join("\n"), last: last ? blockText(last.content) : "" };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// pure helpers
// ---------------------------------------------------------------------------

describe("settings readers", () => {
  const getter = (v: unknown) => <T,>(_k: string, fallback: T): T => (v === undefined ? fallback : (v as T));
  test("voiceTurnModel: default fast, main/off honoured, junk → fast", () => {
    expect(vt.voiceTurnModel(getter(undefined))).toBe("fast");
    expect(vt.voiceTurnModel(getter(null))).toBe("fast");
    expect(vt.voiceTurnModel(getter(" Main "))).toBe("main");
    expect(vt.voiceTurnModel(getter("OFF"))).toBe("off");
    expect(vt.voiceTurnModel(getter("fast"))).toBe("fast");
    expect(vt.voiceTurnModel(getter("turbo"))).toBe("fast");
    expect(vt.voiceTurnModel(getter(42))).toBe("fast");
    expect(
      vt.voiceTurnModel(() => {
        throw new Error("db down");
      }),
    ).toBe("fast");
  });
  test("voiceTurnEffort: default low, valid efforts honoured, junk → low", () => {
    expect(vt.voiceTurnEffort(getter(undefined))).toBe("low");
    for (const e of ["low", "medium", "high", "xhigh", "max"]) expect(vt.voiceTurnEffort(getter(e))).toBe(e as never);
    expect(vt.voiceTurnEffort(getter(" Medium "))).toBe("medium");
    expect(vt.voiceTurnEffort(getter("extreme"))).toBe("low");
    expect(vt.voiceTurnEffort(getter(3))).toBe("low");
  });
});

describe("spokenWords", () => {
  test("strips the voice-note marker(s)", () => {
    expect(vt.spokenWords(SPOKEN)).toBe("What's a good name for a golden retriever puppy?");
    expect(vt.spokenWords("[voice note, 12s]  hello [Voice note, 3s] there")).toBe("hello there");
    expect(vt.spokenWords("[voice note] hi")).toBe("hi");
    expect(vt.spokenWords("plain text")).toBe("plain text");
  });
});

describe("looksToolBound", () => {
  test("obvious tool / live-data requests", () => {
    for (const t of [
      "[voice note, 4s] What's on my calendar tomorrow?",
      "Am I scheduled for anything on Friday",
      "move my meeting with Sam",
      "when is my dentist appointment",
      "any new emails?",
      "check my e-mail",
      "what's in my inbox",
      "remind me to call mom",
      "set a reminder for 5",
      "set an alarm for seven",
      "start a timer for ten minutes",
      "what's the weather like",
      "what's the forecast for Saturday",
      "what's in the news today",
      "can you look up the opening hours",
      "look it up please",
      "search for flights to Rome",
      "search the web for that",
      "google that for me",
      "send a message to Dad",
      "send him the link",
      "text my sister I'm late",
      "turn off the lights",
      "turn on the heater",
      "do I have homework",
      "any assignments due",
      "what are my grades",
      "check Google Classroom",
      "open PowerSchool",
      "what's on my to-do list",
      "read me my todo list",
      "what are my tasks",
      "remember that I parked on level 3",
      "remember to buy milk",
      "add eggs to my shopping list",
    ]) {
      expect([t, vt.looksToolBound(t)]).toEqual([t, true]);
    }
  });
  test("conversation the fast pass can answer", () => {
    for (const t of [
      SPOKEN,
      "what's a good name for a golden retriever puppy",
      "what do you call a group of crows",
      "tell me a joke",
      "how are you today",
      "explain how a turbocharger works",
      "what should I get my mom for her birthday",
    ]) {
      expect([t, vt.looksToolBound(t)]).toEqual([t, false]);
    }
  });
});

describe("buildFastVoicePrompt", () => {
  const base: Parameters<typeof vt.buildFastVoicePrompt>[0] = {
    address: "sir",
    nowIso: "2026-12-10T09:00:00.000Z",
    timezone: "Europe/London",
    profileSummary: "Lives in London; has a dog.",
    memories: [{ subject: "dog", content: "The dog is called Biscuit." }],
    summary: "Talked about puppies.",
    history: [],
    message: SPOKEN,
  };
  test("address on/off", () => {
    expect(vt.buildFastVoicePrompt(base).system).toContain('Address the user as "sir".');
    expect(vt.buildFastVoicePrompt(base).system).toContain("[ESCALATE] Checking your calendar now, sir.");
    const off = vt.buildFastVoicePrompt({ ...base, address: "" }).system;
    expect(off).toContain("Do not use any form of address.");
    expect(off).toContain("[ESCALATE] Checking your calendar now.");
    expect(off).not.toContain("sir");
  });
  test("system carries the persona, the spoken style and the hand-over rule", () => {
    const { system } = vt.buildFastVoicePrompt(base);
    expect(system.startsWith("You are JARVIS, the user's personal AI assistant")).toBe(true);
    expect(system).toContain(vt.VOICE_REPLY_GUIDANCE);
    expect(system).toContain("NO tools");
    expect(system).toContain("Never mention this instruction, a first pass, tools or a hand-over.");
  });
  test("context, memories, summary, clipped recent history, message, ends with Reply:", () => {
    const history = Array.from({ length: 20 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant", text: `msg-${i}` }));
    history.push({ role: "assistant", text: "" });
    history.push({ role: "user", text: "x".repeat(1000) });
    const { prompt } = vt.buildFastVoicePrompt({ ...base, history });
    expect(prompt).toContain("<context>");
    expect(prompt).toContain("2026-12-10T09:00:00.000Z");
    expect(prompt).toContain("Europe/London");
    expect(prompt).toContain("about the user: Lives in London; has a dog.");
    expect(prompt).toContain("- dog: The dog is called Biscuit.");
    expect(prompt).toContain("earlier in this conversation (summary):\nTalked about puppies.");
    expect(prompt).toContain("Recent conversation (oldest first):");
    // last 12 non-empty entries: msg-9 … msg-19 + the long one
    expect(prompt).not.toContain("msg-8\n");
    expect(prompt).toContain("User: msg-10");
    expect(prompt).toContain("JARVIS: msg-9");
    expect(prompt).toContain("JARVIS: msg-19");
    const long = prompt.split("\n").find((l) => l.startsWith("User: xxx"))!;
    expect(long.length).toBe("User: ".length + vt.VOICE_FAST_HISTORY_CHARS);
    expect(long.endsWith("…")).toBe(true);
    expect(prompt).toContain(`The user's voice note: ${SPOKEN}`);
    expect(prompt.trimEnd().endsWith("Reply:")).toBe(true);
  });
  test("empty sections are omitted", () => {
    const { prompt } = vt.buildFastVoicePrompt({ ...base, profileSummary: "", memories: [], summary: "", history: [] });
    expect(prompt).not.toContain("about the user");
    expect(prompt).not.toContain("summary");
    expect(prompt).not.toContain("Recent conversation");
  });
});

describe("parseFastVoiceReply", () => {
  const req = "What's on my calendar?";
  test("a plain reply is the answer", () => {
    expect(vt.parseFastVoiceReply("  Biscuit would suit him, sir.  ", req, "sir")).toEqual({ kind: "answer", text: "Biscuit would suit him, sir." });
  });
  test("sentinel with a model acknowledgement", () => {
    expect(vt.parseFastVoiceReply("[ESCALATE] Checking now, sir.", req, "sir")).toEqual({ kind: "escalate", reason: "sentinel", ack: "Checking now, sir." });
    expect(vt.parseFastVoiceReply("[escalate] On it", req, "sir")).toEqual({ kind: "escalate", reason: "sentinel", ack: "On it." });
  });
  test("sentinel alone → fallback acknowledgement", () => {
    const r = vt.parseFastVoiceReply("[ESCALATE]", req, "sir");
    expect(r.kind).toBe("escalate");
    if (r.kind === "escalate") {
      expect(r.reason).toBe("sentinel");
      expect(r.ack.length).toBeGreaterThan(0);
      expect(r.ack).toContain("sir");
    }
  });
  test("sentinel mid-text still hands over", () => {
    const r = vt.parseFastVoiceReply("Let me think.\n[ESCALATE] Looking into it, sir.\nmore", req, "sir");
    expect(r).toEqual({ kind: "escalate", reason: "sentinel", ack: "Looking into it, sir." });
  });
  test("empty → escalate", () => {
    const r = vt.parseFastVoiceReply("   ", req, "");
    expect(r.kind === "escalate" && r.reason).toBe("empty");
    if (r.kind === "escalate") expect(r.ack).not.toContain("sir");
  });
  test("a hedge is never spoken to the user", () => {
    for (const t of ["I don't have access to your calendar.", "I can't access that, sorry.", "I'm unable to access your email.", "As an AI, I cannot see that.", "I'm not able to check that right now."]) {
      const r = vt.parseFastVoiceReply(t, req, "sir");
      expect([t, r.kind === "escalate" ? r.reason : r.kind]).toEqual([t, "hedge"]);
    }
  });
});

describe("runFastVoicePass", () => {
  const context = (message: string): Parameters<typeof vt.buildFastVoicePrompt>[0] => ({
    address: "sir",
    nowIso: new Date().toISOString(),
    timezone: "UTC",
    profileSummary: "",
    memories: [],
    summary: "",
    history: [],
    message,
  });
  test("tool-bound requests skip the model", async () => {
    let calls = 0;
    const r = await vt.runFastVoicePass({
      complete: async () => {
        calls++;
        return { text: "nope" };
      },
      model: "m",
      effort: "low",
      context: context("[voice note, 4s] What's on my calendar tomorrow?"),
    });
    expect(calls).toBe(0);
    expect(r.kind === "escalate" && r.reason).toBe("heuristic");
    if (r.kind === "escalate") expect(r.ack).toContain("sir");
  });
  test("passes model, effort, prompts, max tokens and a signal", async () => {
    let seen: Record<string, unknown> | null = null;
    const r = await vt.runFastVoicePass({
      complete: async (o) => {
        seen = o as Record<string, unknown>;
        return { text: "Biscuit, sir." };
      },
      model: "fast-x",
      effort: "medium",
      context: context(SPOKEN),
    });
    expect(r).toEqual({ kind: "answer", text: "Biscuit, sir." });
    expect(seen!.model).toBe("fast-x");
    expect(seen!.effort).toBe("medium");
    expect(seen!.maxTokens).toBe(vt.VOICE_FAST_MAX_TOKENS);
    expect(String(seen!.system)).toContain("You are JARVIS");
    expect(String(seen!.prompt)).toContain(SPOKEN);
    expect(seen!.signal).toBeInstanceOf(AbortSignal);
  });
  test("timeout aborts the completion and escalates", async () => {
    let signal: AbortSignal | undefined;
    const r = await vt.runFastVoicePass({
      complete: (o) => {
        signal = o.signal;
        return new Promise((_resolve, reject) => o.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      },
      model: "m",
      effort: "low",
      context: context(SPOKEN),
      budgetMs: 10,
    });
    expect(r.kind === "escalate" && r.reason).toBe("timeout");
    expect(signal?.aborted).toBe(true);
  });
  test("a rejection or a synchronous throw escalates (never throws)", async () => {
    const rejected = await vt.runFastVoicePass({ complete: async () => Promise.reject(new Error("boom")), model: "m", effort: "low", context: context(SPOKEN) });
    expect(rejected.kind === "escalate" && rejected.reason).toBe("error");
    const thrown = await vt.runFastVoicePass({
      complete: () => {
        throw new Error("sync boom");
      },
      model: "m",
      effort: "low",
      context: context(SPOKEN),
    });
    expect(thrown.kind === "escalate" && thrown.reason).toBe("error");
  });
});

describe("voice carry store", () => {
  function memStore() {
    const m = new Map<string, unknown>();
    return { m, store: { get: (k: string) => m.get(k), set: (k: string, v: unknown) => void m.set(k, v), delete: (k: string) => void m.delete(k) } };
  }
  test("empty → null", () => {
    const { store } = memStore();
    expect(vt.renderVoiceCarry(store, "c1")).toBeNull();
    expect(vt.voiceCarryKey("c1")).toBe("conversation.voiceCarry.c1");
  });
  test("record caps at VOICE_CARRY_MAX and clips; render; clear by upTo", () => {
    const { m, store } = memStore();
    for (let i = 1; i <= 10; i++) vt.recordVoiceCarry(store, "c1", { user: `q${i}`, assistant: i === 10 ? "a".repeat(2000) : `a${i}`, at: i });
    const list = m.get(vt.voiceCarryKey("c1")) as { user: string; assistant: string; at: number }[];
    expect(list.length).toBe(vt.VOICE_CARRY_MAX);
    expect(list[0]!.user).toBe("q3");
    expect(list[7]!.assistant.length).toBe(600);
    expect(list[7]!.assistant.endsWith("…")).toBe(true);
    const r = vt.renderVoiceCarry(store, "c1")!;
    expect(r.upTo).toBe(10);
    expect(r.text).toContain("User: q3\nJARVIS: a3");
    expect(r.text).not.toContain("q2");
    vt.clearVoiceCarry(store, "c1", 8);
    expect((m.get(vt.voiceCarryKey("c1")) as unknown[]).length).toBe(2);
    vt.clearVoiceCarry(store, "c1", 10);
    expect(m.has(vt.voiceCarryKey("c1"))).toBe(false);
    expect(vt.renderVoiceCarry(store, "c1")).toBeNull();
  });
  test("junk in the store reads as empty", () => {
    const { m, store } = memStore();
    m.set(vt.voiceCarryKey("c1"), "garbage");
    expect(vt.renderVoiceCarry(store, "c1")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// integration through agent.handleInbound
// ---------------------------------------------------------------------------

describe("handleInbound: unchanged paths", () => {
  test("typed message, no hooks → one full turn, no fast pass, no voice guidance", async () => {
    freshConversation();
    const p = useProvider();
    const reply = await agent.handleInbound({ channel: TG, senderId: "4242", text: "What's a good name for a golden retriever puppy?" } as InboundMessage);
    expect(reply).toBe("Full turn reply.");
    expect(p.completeCalls.length).toBe(0);
    expect(p.requests.length).toBe(1);
    const { system, last } = requestText(p.requests[0]!);
    for (const s of [system, last]) {
      expect(s).not.toContain(vt.VOICE_REPLY_CONTEXT);
      expect(s).not.toContain(vt.VOICE_REPLY_GUIDANCE);
    }
  });
  test("spoken text without hooks or with spoken:false → same as typed", async () => {
    for (const h of [undefined, { spoken: false }]) {
      freshConversation();
      const p = useProvider();
      const interim: string[] = [];
      const reply = await agent.handleInbound(spoken(), h ? { ...h, interim: (t) => void interim.push(t) } : undefined);
      expect(reply).toBe("Full turn reply.");
      expect(p.completeCalls.length).toBe(0);
      expect(p.requests.length).toBe(1);
      expect(interim).toEqual([]);
      expect(requestText(p.requests[0]!).last).not.toContain(vt.VOICE_REPLY_CONTEXT);
    }
  });
});

describe("handleInbound: fast voice turn", () => {
  test("fast answer: one completion on the fast model, no stream, persisted exchange", async () => {
    const convId = freshConversation();
    const p = useProvider({ complete: answer("Biscuit would suit a golden retriever nicely, sir.") });
    const t = recordingTrace();
    const h = hooks({ trace: t.trace });
    const reply = await agent.handleInbound(spoken(), h.hooks);
    expect(reply).toBe("Biscuit would suit a golden retriever nicely, sir.");
    expect(p.completeCalls.length).toBe(1);
    expect(p.completeCalls[0]!.model).toBe(FAST);
    expect(p.completeCalls[0]!.effort).toBe("low");
    expect(p.completeCalls[0]!.prompt).toContain(SPOKEN);
    expect(p.requests.length).toBe(0);
    expect(h.interim).toEqual([]);
    const msgs = mk2.listMessages(convId);
    expect(msgs.map((m) => [m.role, m.text])).toEqual([
      ["user", SPOKEN],
      ["assistant", "Biscuit would suit a golden retriever nicely, sir."],
    ]);
    expect(msgs[1]!.model).toBe(FAST);
    expect(t.marks).toContain("agent_start");
    expect(t.marks).toContain("agent_done");
    expect(t.info.path).toBe("fast");
    expect(t.info.model).toBe(FAST);
    expect(t.info.effort).toBe("low");
  });

  test("[ESCALATE] → acknowledgement once, then ONE full turn with the voice reply style", async () => {
    const convId = freshConversation();
    const p = useProvider({
      complete: answer("[ESCALATE] Checking now, sir."),
      script: [{ text: "Let me see.", toolUses: [{ name: "voice_probe", input: {} }] }, { text: "Here is the full answer, sir." }],
    });
    const t = recordingTrace();
    const h = hooks({ trace: t.trace });
    ran.length = 0;
    const reply = await agent.handleInbound(spoken(), h.hooks);
    expect(h.interim).toEqual(["Checking now, sir."]);
    expect(reply).toBe("Here is the full answer, sir.");
    expect(p.completeCalls.length).toBe(1);
    expect(p.requests.length).toBe(2);
    expect(p.requests[0]!.model).toBe(MAIN);
    expect(p.requests[0]!.effort).toBe("high");
    const { last } = requestText(p.requests[0]!);
    expect(last).toContain(SPOKEN);
    expect(last).toContain(vt.VOICE_REPLY_CONTEXT);
    expect(ran).toEqual(["voice_probe"]);
    const users = mk2.listMessages(convId).filter((m) => m.role === "user" && m.text === SPOKEN);
    expect(users.length).toBe(1);
    expect(t.info.path).toBe("escalated");
    expect(t.info.model).toBe(MAIN);
    expect(t.toolCalls()).toBe(1);
    expect(t.info.iterations).toBe(2);
    expect(t.marks).toEqual(expect.arrayContaining(["agent_start", "agent_first_token", "agent_done"]));
  });

  test("completion rejects → fallback acknowledgement, full turn", async () => {
    freshConversation();
    const p = useProvider({ complete: () => Promise.reject(new Error("provider down")) });
    const h = hooks();
    const reply = await agent.handleInbound(spoken(), h.hooks);
    expect(h.interim.length).toBe(1);
    expect(h.interim[0]).toContain("sir");
    expect(reply).toBe("Full turn reply.");
    expect(p.requests.length).toBe(1);
    expect(requestText(p.requests[0]!).last).toContain(vt.VOICE_REPLY_CONTEXT);
  });

  test("completion slower than the budget → aborted, fallback acknowledgement, full turn", async () => {
    freshConversation();
    agent._setVoiceFastBudgetForTests(20);
    let aborted = false;
    const p = useProvider({
      complete: async (o) => {
        o.signal?.addEventListener("abort", () => (aborted = true));
        await sleep(300);
        return { text: "Too late." };
      },
    });
    const h = hooks();
    const reply = await agent.handleInbound(spoken(), h.hooks);
    expect(aborted).toBe(true);
    expect(h.interim.length).toBe(1);
    expect(reply).toBe("Full turn reply.");
    expect(p.requests.length).toBe(1);
  });

  test("tool-bound request → no completion, acknowledgement, full turn", async () => {
    freshConversation();
    const p = useProvider({ complete: answer("should not be used") });
    const h = hooks();
    const reply = await agent.handleInbound(spoken("[voice note, 4s] What's on my calendar tomorrow?"), h.hooks);
    expect(p.completeCalls.length).toBe(0);
    expect(h.interim.length).toBe(1);
    expect(reply).toBe("Full turn reply.");
    expect(p.requests.length).toBe(1);
  });

  test("voiceTurn.model = main uses agent.model; off skips the pass entirely", async () => {
    freshConversation();
    repo.setSetting(vt.VOICE_TURN_MODEL_KEY, "main");
    const p1 = useProvider({ complete: answer("Biscuit, sir.") });
    expect(await agent.handleInbound(spoken(), hooks().hooks)).toBe("Biscuit, sir.");
    expect(p1.completeCalls[0]!.model).toBe(MAIN);

    freshConversation();
    repo.setSetting(vt.VOICE_TURN_MODEL_KEY, "off");
    const p2 = useProvider({ complete: answer("Biscuit, sir.") });
    const t = recordingTrace();
    const h = hooks({ trace: t.trace });
    expect(await agent.handleInbound(spoken(), h.hooks)).toBe("Full turn reply.");
    expect(p2.completeCalls.length).toBe(0);
    expect(h.interim).toEqual([]);
    expect(requestText(p2.requests[0]!).last).not.toContain(vt.VOICE_REPLY_CONTEXT);
    expect(t.info.path).toBe("full");
    expect(t.marks).toEqual(expect.arrayContaining(["agent_start", "agent_done"]));
  });

  test("voiceTurn.effort reaches the completion", async () => {
    freshConversation();
    repo.setSetting(vt.VOICE_TURN_EFFORT_KEY, "medium");
    const p = useProvider({ complete: answer("Biscuit, sir.") });
    await agent.handleInbound(spoken(), hooks().hooks);
    expect(p.completeCalls[0]!.effort).toBe("medium");
  });

  test("failed transcription or an image → no fast pass, no acknowledgement", async () => {
    freshConversation();
    const p = useProvider({ complete: answer("Biscuit, sir.") });
    const h = hooks();
    expect(await agent.handleInbound(spoken(SPOKEN, { voice: { transcribed: false } }), h.hooks)).toBe("Full turn reply.");
    expect(p.completeCalls.length).toBe(0);
    expect(h.interim).toEqual([]);

    freshConversation();
    const p2 = useProvider({ complete: answer("Biscuit, sir.") });
    const msg = spoken();
    msg.attachments = [...(msg.attachments ?? []), { name: "photo", mediaType: "image/png", dataBase64: "iVBORw0KGgo=" } as never];
    expect(await agent.handleInbound(msg, h.hooks)).toBe("Full turn reply.");
    expect(p2.completeCalls.length).toBe(0);
  });

  test("pending approval → no completion, full turn (it sees the approvals)", async () => {
    freshConversation();
    const broker = agent.getApprovalBroker();
    const a = await broker.request({ toolName: "voice_send", input: {}, effect: "send a test message", risk: "send", actor: { kind: "system" } });
    try {
      const p = useProvider({ complete: answer("Biscuit, sir.") });
      const h = hooks();
      const reply = await agent.handleInbound(spoken(), h.hooks);
      expect(p.completeCalls.length).toBe(0);
      expect(h.interim.length).toBe(1);
      expect(reply).toBe("Full turn reply.");
      expect(p.requests.length).toBe(1);
    } finally {
      await broker.resolve(a.id, "denied", "test");
    }
  });

  test("claude-cli: a fast answer is carried into the next full turn, then cleared", async () => {
    const convId = freshConversation();
    const p = useProvider({ id: "claude-cli", complete: answer("Biscuit would suit him, sir.") });
    expect(await agent.handleInbound(spoken(), hooks().hooks)).toBe("Biscuit would suit him, sir.");
    expect(repo.getSetting<unknown>(vt.voiceCarryKey(convId), null)).not.toBeNull();

    const reply = await agent.handleInbound({ channel: TG, senderId: "4242", text: "And a name for a cat?" } as InboundMessage);
    expect(reply).toBe("Full turn reply.");
    const { last } = requestText(p.requests[0]!);
    expect(last).toContain("Biscuit would suit him, sir.");
    expect(last).toContain("golden retriever");
    expect(repo.getSetting<unknown>(vt.voiceCarryKey(convId), null)).toBeNull();
  });

  test("forgetConversationState drops the carry-over", () => {
    const convId = freshConversation();
    repo.setSetting(vt.voiceCarryKey(convId), [{ user: "q", assistant: "a", at: 1 }]);
    agent.forgetConversationState(convId);
    expect(repo.getSetting<unknown>(vt.voiceCarryKey(convId), null)).toBeNull();
  });
});

describe("runAgentTurn effort", () => {
  test("a per-turn effort reaches the provider; otherwise agent.effort", async () => {
    const c1 = freshConversation();
    const p1 = useProvider();
    await agent.runAgentTurn({ conversationId: c1, channel: TG, input: { text: "hello" }, effort: "low" });
    expect(p1.requests[0]!.effort).toBe("low");

    const c2 = freshConversation();
    const p2 = useProvider();
    await agent.runAgentTurn({ conversationId: c2, channel: TG, input: { text: "hello" } });
    expect(p2.requests[0]!.effort).toBe("high");
  });
});
