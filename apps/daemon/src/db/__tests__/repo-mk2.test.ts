// Runs against an in-memory SQLite (JARVIS_DB_PATH=":memory:" must be set
// before client.ts is imported — hence the dynamic imports below).
import { beforeAll, describe, expect, test } from "bun:test";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = process.env.JARVIS_DATA_DIR || `${process.env.TMPDIR || "/tmp"}/jarvis-test-${process.pid}`;

const client = await import("../client");
const mk2 = await import("../repo-mk2");

beforeAll(() => {
  client.ensureSchema();
});

describe("schema bootstrap", () => {
  test("creates every Mark II table and the FTS index", () => {
    const names = client.sqlite
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type IN ('table','view') ORDER BY name")
      .all()
      .map((r) => r.name);
    for (const t of [
      "conversations",
      "messages",
      "memories",
      "events",
      "pulses",
      "approvals",
      "tool_calls",
      "protocols",
      "protocol_runs",
      "channel_pairings",
      "mcp_servers",
    ]) {
      expect(names).toContain(t);
    }
    expect(client.isFtsAvailable()).toBe(true);
    expect(names).toContain("memories_fts");
  });

  test("ensureSchema is idempotent", () => {
    expect(() => client.ensureSchema()).not.toThrow();
  });
});

describe("conversations + messages", () => {
  test("getOrCreateMain is stable and appendMessages keeps order", () => {
    const a = mk2.getOrCreateMain();
    const b = mk2.getOrCreateMain();
    expect(a.id).toBe("main");
    expect(b.id).toBe(a.id);

    const ts = Date.now();
    mk2.appendMessages("main", [
      { role: "user", content: [{ type: "text", text: "hello" }], text: "hello", createdAt: ts },
      { role: "assistant", content: [{ type: "text", text: "Good evening, sir." }], text: "Good evening, sir.", model: "claude-opus-5-5", provider: "anthropic", createdAt: ts },
      { role: "user", content: "again", text: "again", createdAt: ts },
    ]);
    const list = mk2.listMessages("main", 2);
    expect(list.length).toBe(2);
    expect(list[0]!.role).toBe("assistant");
    expect(list[1]!.text).toBe("again");
    expect(list[0]!.createdAt).toBeLessThan(list[1]!.createdAt);
    expect(mk2.countMessages("main")).toBe(3);

    const convs = mk2.listConversations();
    expect(convs[0]!.id).toBe("main");
    expect(convs[0]!.messageCount).toBe(3);

    mk2.setConversationSummary("main", "We greeted each other.");
    expect(mk2.getConversation("main")!.summary).toBe("We greeted each other.");

    const side = mk2.createConversation({ title: "Side", channelOrigin: "telegram" });
    expect(mk2.deleteConversation(side.id)).toBe(true);
    expect(mk2.getConversation(side.id)).toBeNull();
    // main is cleared, never deleted
    expect(mk2.deleteConversation("main")).toBe(true);
    expect(mk2.getConversation("main")).not.toBeNull();
    expect(mk2.countMessages("main")).toBe(0);
  });
});

describe("memories: FTS search + dedupe", () => {
  test("search ranks the relevant memory first (FTS5 bm25)", () => {
    mk2.insertMemory({ kind: "project", subject: "Fox Golf rebuild", content: "Rebuilding golfthefox.com as a Next.js site, noindexed on Vercel; pitch goes to Cheri." });
    mk2.insertMemory({ kind: "preference", subject: "Coffee order", content: "Prefers a flat white, oat milk, no sugar." });
    mk2.insertMemory({ kind: "fact", subject: "Mac RAM", content: "The Mac has 16GB RAM; never run next dev and Chrome together." });

    const hits = mk2.searchMemories("golf site vercel");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.memory.subject).toBe("Fox Golf rebuild");
    expect(hits[0]!.score).toBeGreaterThan(0);

    const ram = mk2.searchMemories("how much memory does the mac have");
    expect(ram[0]!.memory.subject).toBe("Mac RAM");

    expect(mk2.searchMemories("")).toEqual([]);
    expect(mk2.searchMemories("!!! ??? ''")).toEqual([]);
  });

  test("search stays in sync through update + delete (triggers)", () => {
    const m = mk2.insertMemory({ kind: "fact", subject: "Dentist", content: "Dentist appointment is at Shoreline Dental." });
    expect(mk2.searchMemories("shoreline dental")[0]!.memory.id).toBe(m.id);
    mk2.updateMemory(m.id, { content: "Dentist moved to Riverside Smiles." });
    expect(mk2.searchMemories("shoreline").find((h) => h.memory.id === m.id)).toBeUndefined();
    expect(mk2.searchMemories("riverside")[0]!.memory.id).toBe(m.id);
    mk2.deleteMemory(m.id);
    expect(mk2.searchMemories("riverside").find((h) => h.memory.id === m.id)).toBeUndefined();
  });

  test("findDuplicateMemory: exact subject OR high content similarity", () => {
    const bySubject = mk2.findDuplicateMemory({ subject: "  fox golf REBUILD ", content: "totally different text here" });
    expect(bySubject?.reason).toBe("subject");
    expect(bySubject?.memory.subject).toBe("Fox Golf rebuild");

    const byContent = mk2.findDuplicateMemory({
      subject: "Machine memory",
      content: "The Mac has 16GB RAM, never run next dev and Chrome together.",
    });
    expect(byContent?.reason).toBe("content");
    expect(byContent?.memory.subject).toBe("Mac RAM");
    expect(byContent!.score).toBeGreaterThanOrEqual(0.6);

    const none = mk2.findDuplicateMemory({ subject: "Dog's name", content: "The dog is called Biscuit." });
    expect(none).toBeNull();
  });

  test("rememberMemory inserts once and merges duplicates", () => {
    const before = mk2.countMemories();
    const a = mk2.rememberMemory({ kind: "person", subject: "Jennifer Higgins", content: "Runs Whole Health Wellness." });
    expect(a.created).toBe(true);
    const b = mk2.rememberMemory({ kind: "person", subject: "Jennifer Higgins", content: "Runs Whole Health Wellness in CT.", confidence: 0.95 });
    expect(b.created).toBe(false);
    expect(b.memory.id).toBe(a.memory.id);
    expect(b.memory.content).toBe("Runs Whole Health Wellness in CT.");
    expect(b.memory.confidence).toBe(0.95);
    expect(mk2.countMemories()).toBe(before + 1);
  });

  test("archived memories are hidden from search/list by default", () => {
    const m = mk2.insertMemory({ kind: "event", subject: "Old conference", content: "Spoke at a zebra-themed conference in 2019." });
    mk2.archiveMemory(m.id);
    expect(mk2.searchMemories("zebra conference").length).toBe(0);
    expect(mk2.searchMemories("zebra conference", { includeArchived: true }).length).toBe(1);
    expect(mk2.listMemories().find((x) => x.id === m.id)).toBeUndefined();
  });

  test("LIKE fallback helpers behave", () => {
    expect(mk2.tokenize("Hello, World! a b2")).toEqual(["hello", "world", "b2"]);
    expect(mk2.tokenSimilarity("the quick brown fox", "the quick brown fox")).toBe(1);
    expect(mk2.tokenSimilarity("alpha beta", "gamma delta")).toBe(0);
    expect(mk2.ftsQuery('he said "hi" OR bye')).toBe('"he" OR "said" OR "hi" OR "or" OR "bye"');
    expect(mk2.ftsQuery("   ")).toBeNull();
  });
});

describe("events: fingerprint dedupe", () => {
  test("identical fingerprints within 24h are dropped; explicit fingerprint wins", () => {
    const a = mk2.insertEvent({ type: "system.battery_low", title: "Battery at 12%", source: "system_info", urgency: "high" });
    expect(a.deduped).toBe(false);
    expect(a.event.fingerprint).toBe("system.battery_low:Battery at 12%");

    const b = mk2.insertEvent({ type: "system.battery_low", title: "Battery at 12%", source: "system_info" });
    expect(b.deduped).toBe(true);
    expect(b.event.id).toBe(a.event.id);

    const c = mk2.insertEvent({ type: "system.battery_low", title: "Battery at 11%", source: "system_info", fingerprint: "battery-low" });
    expect(c.deduped).toBe(false);
    const d = mk2.insertEvent({ type: "system.battery_low", title: "Battery at 9%", source: "system_info", fingerprint: "battery-low" });
    expect(d.deduped).toBe(true);

    // outside the window → accepted
    const e = mk2.insertEvent({ type: "system.battery_low", title: "Battery at 12%", source: "system_info" }, { windowMs: 0 });
    expect(e.deduped).toBe(false);

    expect(mk2.countUnhandledEvents()).toBeGreaterThanOrEqual(3);
    const unhandled = mk2.listUnhandledEvents();
    expect(mk2.markEventsHandled(unhandled.map((x) => x.id))).toBe(unhandled.length);
    expect(mk2.countUnhandledEvents()).toBe(0);
    expect(mk2.getEvent(a.event.id)!.handledAt).not.toBeNull();
  });

  test("pulses persist their events and decisions", () => {
    // Unique fingerprint: other suites may have inserted the same type+title into the shared :memory: DB.
    const ev = mk2.insertEvent({ type: "calendar.upcoming", title: "Standup in 20 min", source: "gcal", data: { id: "x" }, fingerprint: `pulse-test-${Date.now()}` }).event;
    const p = mk2.insertPulse({ events: [ev], decision: "notify", text: "Standup in twenty minutes, sir.", channel: "web,macos-notify", model: "claude-opus-5-5" });
    // Other suites share the in-process :memory: DB, so assert by id rather than list order.
    const stored = mk2.getPulse(p.id)!;
    expect(stored.id).toBe(p.id);
    expect(stored.events[0]!.data).toEqual({ id: "x" });
    expect(mk2.listPulses(500).some((x) => x.id === p.id)).toBe(true);
    mk2.insertPulse({ events: [], decision: "stay_quiet", text: "Nothing worth interrupting for." });
    expect(mk2.lastNotifyingPulse()!.decision.startsWith("notify")).toBe(true);
  });

  test("housekeeping: prunePulses drops only old rows, trimConversation keeps the newest turns", () => {
    const old = mk2.insertPulse({ events: [], decision: "stay_quiet", text: "old" });
    const fresh = mk2.insertPulse({ events: [], decision: "stay_quiet", text: "fresh" });
    client.sqlite.run("UPDATE pulses SET created_at = ? WHERE id = ?", [Date.now() - 40 * mk2.DAY_MS, old.id]);
    expect(mk2.prunePulses(30 * mk2.DAY_MS)).toBeGreaterThanOrEqual(1);
    expect(mk2.getPulse(old.id)).toBeNull();
    expect(mk2.getPulse(fresh.id)).not.toBeNull();

    const conv = mk2.getOrCreatePulseConversation();
    const ts = Date.now();
    for (let i = 0; i < 10; i++) {
      const rows = mk2.appendMessages(conv.id, [
        { role: "user", content: `u${i}`, text: `u${i}`, createdAt: ts },
        { role: "assistant", content: `a${i}`, text: `a${i}`, createdAt: ts },
      ]);
      // appendMessages stamps now()-based times; batches in the same ms collide, so pin them.
      rows.forEach((r, j) => client.sqlite.run("UPDATE messages SET created_at = ? WHERE id = ?", [ts + i * 10 + j, r.id]));
    }
    expect(mk2.countMessages(conv.id)).toBe(20);
    expect(mk2.trimConversation(conv.id, 5)).toBe(15);
    const left = mk2.listMessages(conv.id, 100);
    expect(left.map((m) => m.text)).toEqual(["a7", "u8", "a8", "u9", "a9"]);
    expect(mk2.trimConversation(conv.id, 5)).toBe(0); // exactly `keep` rows left: no-op
    expect(mk2.trimConversation(conv.id, 100)).toBe(0);
    expect(mk2.trimConversation("no-such-conversation", 1)).toBe(0);
    expect(mk2.trimConversation(conv.id, 0)).toBe(5);
    expect(mk2.countMessages(conv.id)).toBe(0);
  });
});

describe("approvals", () => {
  test("resolve by human code (case-insensitive) and by id; codes are 4 unambiguous chars", () => {
    const ap = mk2.createApproval({
      toolName: "gmail_send",
      input: { to: "a@b.c" },
      effect: "Send an email to a@b.c",
      risk: "send",
      actor: { kind: "agent", conversationId: "main", turnId: "t1" },
    });
    expect(ap.code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/);
    expect(ap.status).toBe("pending");
    expect(ap.expiresAt - ap.createdAt).toBe(30 * 60 * 1000);
    expect(mk2.listPendingApprovals().map((a) => a.id)).toContain(ap.id);
    expect(mk2.countPendingApprovals()).toBe(1);

    const resolved = mk2.resolveApproval(ap.code.toLowerCase(), "approved", "telegram:123");
    expect(resolved?.status).toBe("approved");
    expect(resolved?.resolvedVia).toBe("telegram:123");
    expect(resolved?.actor).toEqual({ kind: "agent", conversationId: "main", turnId: "t1" });
    // second resolve is a no-op
    expect(mk2.resolveApproval(ap.code, "denied")).toBeNull();
    expect(mk2.countPendingApprovals()).toBe(0);

    const ap2 = mk2.createApproval({ toolName: "run_command", input: { cmd: "rm -rf x" }, effect: "Delete x", risk: "shell", actor: { kind: "system" } });
    expect(mk2.resolveApproval(ap2.id, "denied", "web")?.status).toBe("denied");
  });

  test("expired approvals cannot be resolved and are marked expired", () => {
    const ap = mk2.createApproval({ toolName: "x", input: null, effect: "x", risk: "write", actor: { kind: "system" }, timeoutMs: -1 });
    expect(mk2.resolveApproval(ap.code, "approved")).toBeNull();
    expect(mk2.getApproval(ap.id)!.status).toBe("expired");
    expect(mk2.listPendingApprovals().find((a) => a.id === ap.id)).toBeUndefined();
  });

  test("tool_calls audit round-trips and truncates", () => {
    const rec = mk2.insertToolCall({
      toolName: "read_file",
      connectorId: "filesystem",
      actor: { kind: "user", via: "web" },
      input: { path: "/tmp/x", blob: "y".repeat(20_000) },
      outputSummary: "z".repeat(5_000),
      isError: false,
      decision: "auto",
      approvalId: null,
      startedAt: Date.now(),
      durationMs: 12.6,
    });
    expect(rec.durationMs).toBe(13);
    expect(rec.outputSummary.length).toBe(2_000);
    expect((rec.input as { truncated?: boolean }).truncated).toBe(true);
    expect(mk2.listToolCalls({ toolName: "read_file" })[0]!.id).toBe(rec.id);
    expect(mk2.countToolCalls()).toBe(1);
  });
});

describe("protocols + runs", () => {
  test("lifecycle: create → run → log → finish, counters update", () => {
    const p = mk2.createProtocol({
      name: "Morning brief",
      goal: "Summarise calendar + inbox",
      definition: { kind: "toolchain", steps: [{ id: "cal", tool: "gcal_list", input: {}, onError: "stop" }] },
      trigger: { type: "cron", expr: "0 8 * * *" },
      policy: "auto",
      status: "active",
    });
    expect(p.kind).toBe("toolchain");
    expect(mk2.listActiveProtocols().map((x) => x.id)).toContain(p.id);

    const run = mk2.createProtocolRun({ protocolId: p.id, trigger: "cron" });
    expect(run.status).toBe("queued");
    mk2.startProtocolRun(run.id);
    mk2.appendProtocolRunLog(run.id, { level: "info", message: "step cal ok", step: "cal" });
    const done = mk2.finishProtocolRun(run.id, { status: "succeeded", outputText: "All quiet." });
    expect(done!.status).toBe("succeeded");
    expect(done!.log.length).toBe(1);
    expect(done!.log[0]!.step).toBe("cal");
    expect(done!.startedAt).not.toBeNull();

    const after = mk2.getProtocol(p.id)!;
    expect(after.runCount).toBe(1);
    expect(after.lastRunAt).not.toBeNull();

    const stale = mk2.createProtocolRun({ protocolId: p.id });
    mk2.startProtocolRun(stale.id);
    expect(mk2.failStaleProtocolRuns()).toBe(1);
    expect(mk2.getProtocolRun(stale.id)!.status).toBe("failed");

    mk2.updateProtocol(p.id, { status: "paused", definition: { kind: "script", source: "console.log(1)" } });
    expect(mk2.getProtocol(p.id)!.kind).toBe("script");
    expect(mk2.listProtocolRuns({ protocolId: p.id }).length).toBe(2);
    expect(mk2.deleteProtocol(p.id)).toBe(true);
    expect(mk2.listProtocolRuns({ protocolId: p.id }).length).toBe(0);
  });
});

describe("channel pairings", () => {
  test("pending → confirm by 6-digit code → allowlisted → revoke", () => {
    const pr = mk2.createPairing({ channel: "telegram", target: "123456789" });
    expect(pr.code).toMatch(/^\d{6}$/);
    expect(pr.status).toBe("pending");
    expect(mk2.isTargetAllowed("telegram", "123456789")).toBe(false);
    // re-request returns the same pending row
    expect(mk2.createPairing({ channel: "telegram", target: "123456789" }).id).toBe(pr.id);

    expect(mk2.confirmPairing("000000")).toBeNull();
    const ok = mk2.confirmPairing(pr.code, "Beni's phone");
    expect(ok?.status).toBe("confirmed");
    expect(ok?.label).toBe("Beni's phone");
    expect(mk2.isTargetAllowed("telegram", "123456789")).toBe(true);
    expect(mk2.listAllowedTargets("telegram")).toEqual(["123456789"]);
    // confirming twice fails
    expect(mk2.confirmPairing(pr.id)).toBeNull();

    expect(mk2.revokePairing(pr.id)?.status).toBe("revoked");
    expect(mk2.isTargetAllowed("telegram", "123456789")).toBe(false);
    expect(mk2.revokePairing(pr.id)).toBeNull();
    // a new request after revoke makes a fresh pending row
    expect(mk2.createPairing({ channel: "telegram", target: "123456789" }).status).toBe("pending");
  });
});

describe("mcp servers", () => {
  test("CRUD + validation + masking", () => {
    const s = mk2.createMcpServer({ name: "github", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_TOKEN: "ghp_secret1234" } });
    expect(s.trusted).toBe(false);
    expect(s.enabled).toBe(true);
    expect(() => mk2.createMcpServer({ name: "github", transport: "stdio", command: "x" })).toThrow(/already exists/);
    expect(() => mk2.createMcpServer({ name: "bad", transport: "http" })).toThrow(/url/);
    expect(mk2.setMcpServerTrusted(s.id, true)!.trusted).toBe(true);
    expect(mk2.listMcpServers({ enabledOnly: true }).length).toBe(1);
    mk2.setMcpServerEnabled(s.id, false);
    expect(mk2.listMcpServers({ enabledOnly: true }).length).toBe(0);
    expect(mk2.maskMcpServer(mk2.getMcpServer(s.id)!).env.GITHUB_TOKEN).toBe("••••34");
    expect(mk2.getMcpServerByName("github")!.args).toEqual(["-y", "@modelcontextprotocol/server-github"]);
    expect(mk2.deleteMcpServer(s.id)).toBe(true);
    expect(mk2.getMcpServer(s.id)).toBeNull();
  });
});

describe("unglueText", () => {
  const { unglueText } = mk2;
  test("separates text blocks that were stored run together around a tool call", () => {
    const content = [
      { type: "text", text: "Checking the calendar." },
      { type: "tool_use", id: "t1", name: "gcal_list", input: {} },
      { type: "text", text: "You have three meetings." },
    ];
    expect(unglueText("Checking the calendar.You have three meetings.", content)).toBe("Checking the calendar.\n\nYou have three meetings.");
  });
  test("leaves everything else exactly as stored", () => {
    expect(unglueText("One block.", [{ type: "text", text: "One block." }])).toBe("One block.");
    // Already separated (saved after the fix), or not simply the blocks joined: untouched.
    const blocks = [{ type: "text", text: "A." }, { type: "text", text: "\n\nB." }];
    expect(unglueText("A.\n\nB.", blocks)).toBe("A.\n\nB.");
    expect(unglueText("A summary written elsewhere.", [{ type: "text", text: "A." }, { type: "text", text: "B." }])).toBe("A summary written elsewhere.");
    expect(unglueText("plain", "plain")).toBe("plain");
    expect(unglueText("", [])).toBe("");
  });
});

describe("conversation titles", () => {
  test("an unnamed conversation is listed under its first user message; a stored title wins", () => {
    const conv = mk2.createConversation({ title: null, channelOrigin: "web" });
    mk2.appendMessages(conv.id, [
      { role: "user", content: [{ type: "text", text: "Find me the cheapest flight to Lisbon in the first week of March, please" }], text: "Find me the cheapest flight to Lisbon in the first week of March, please", createdAt: 1_000 },
      { role: "assistant", content: [{ type: "text", text: "On it." }], text: "On it.", createdAt: 2_000 },
      { role: "user", content: [{ type: "text", text: "And a hotel." }], text: "And a hotel.", createdAt: 3_000 },
    ]);
    const listed = () => mk2.listConversations(500).find((c) => c.id === conv.id)!;
    expect(listed().title).toBe("Find me the cheapest flight to Lisbon in the…");
    expect(mk2.getConversation(conv.id)!.title).toBeNull(); // derived for the list only, never stored
    mk2.setConversationTitle(conv.id, "Lisbon trip");
    expect(listed().title).toBe("Lisbon trip");
  });

  test("deriveConversationTitle: short text as is, nothing for empty or image-only", () => {
    expect(mk2.deriveConversationTitle("  What's on\n today? ")).toBe("What's on today?");
    expect(mk2.deriveConversationTitle("")).toBeNull();
    expect(mk2.deriveConversationTitle(null)).toBeNull();
    expect(mk2.deriveConversationTitle("(image)")).toBeNull();
    expect(mk2.deriveConversationTitle("a".repeat(80))).toBe(`${"a".repeat(48)}…`);
  });
});
