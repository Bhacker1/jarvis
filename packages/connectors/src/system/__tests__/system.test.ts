import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOL_NAME_PATTERN, toolInputJsonSchema, type Tool } from "@jarvis/core";
import { makeTestCtx, resultText } from "../../_util/sys-test-ctx";
import { systemConnectors } from "..";
import { appleConnectors } from "../../apple";

const { connectorCtx, toolCtx, stopAll } = makeTestCtx({ dataDir: mkdtempSync(join(tmpdir(), "jarvis-data-")) });
afterAll(() => {
  stopAll();
  rmSync(connectorCtx.dataDir, { recursive: true, force: true });
});

const allTools = (): Tool[] => [...systemConnectors, ...appleConnectors].flatMap((c) => c.tools(connectorCtx));
const tool = (name: string): Tool => {
  const t = allTools().find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};

describe("contract conformance (system + apple)", () => {
  test("connector ids unique, categories correct, descriptions present", () => {
    const ids = [...systemConnectors, ...appleConnectors].map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of systemConnectors) expect(c.category).toBe("system");
    for (const c of appleConnectors) expect(c.category).toBe("apple");
    for (const c of [...systemConnectors, ...appleConnectors]) {
      expect(c.description.length).toBeGreaterThan(20);
      expect(typeof c.selfTest).toBe("function");
      expect(Array.isArray(c.requirements)).toBe(true);
    }
    expect(systemConnectors.map((c) => c.id).sort()).toEqual(["applescript", "clipboard", "filesystem", "notify", "open", "process", "screen", "screenshot", "shell", "shortcuts", "spotlight", "system_info"]);
    expect(appleConnectors.map((c) => c.id).sort()).toEqual(["calendar_app", "contacts", "finder", "mail", "messages", "music", "notes", "reminders", "safari"]);
  });
  test("tool names unique, valid, with rich descriptions and object schemas", () => {
    const tools = allTools();
    const names = tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).not.toContain("notify"); // reserved for the pulse engine
    for (const t of tools) {
      expect(t.name).toMatch(TOOL_NAME_PATTERN);
      expect(t.description.length).toBeGreaterThan(60);
      expect(["read", "write", "send", "destructive", "shell"]).toContain(t.risk);
      const { schema } = toolInputJsonSchema(t.inputSchema);
      expect(schema.type).toBe("object");
      // Every property must carry a description for the model.
      for (const [k, v] of Object.entries((schema.properties ?? {}) as Record<string, Record<string, unknown>>)) {
        const desc = v.description ?? (Array.isArray(v.anyOf) ? (v.anyOf as Record<string, unknown>[]).find((x) => x.description)?.description : undefined);
        expect(`${t.name}.${k}:${desc ?? ""}`).not.toMatch(/:$/);
      }
    }
  });
  test("risk levels follow spec §2", () => {
    const expectRisk: Record<string, Tool["risk"]> = {
      run_command: "shell",
      run_applescript: "shell",
      run_jxa: "shell",
      read_file: "read",
      list_dir: "read",
      search_files: "read",
      write_file: "write",
      move_path: "write",
      delete_path: "destructive",
      list_processes: "read",
      kill_process: "destructive",
      clipboard_get: "read",
      clipboard_set: "write",
      take_screenshot: "read",
      look_at_screen: "read",
      look_at_window: "read",
      system_info: "read",
      open_item: "write",
      macos_notify: "write",
      speak: "write",
      list_shortcuts: "read",
      run_shortcut: "write",
      spotlight_search: "read",
      send_imessage: "send",
      read_recent_messages: "read",
      mail_list_inbox: "read",
      mail_search: "read",
      mail_read: "read",
      send_mail: "send",
      notes_create: "write",
      reminders_complete: "write",
      calendar_app_create_event: "write",
      contacts_search: "read",
      music_control: "write",
      safari_current_page_text: "read",
      safari_open_url: "write",
      finder_reveal: "write",
      finder_move_to_trash: "destructive",
    };
    for (const [name, risk] of Object.entries(expectRisk)) expect(`${name}:${tool(name).risk}`).toBe(`${name}:${risk}`);
  });
  test("system connectors report ready on macOS", async () => {
    for (const c of systemConnectors) {
      const s = await c.status(connectorCtx);
      expect(`${c.id}:${s.state}:${s.detail}`).toMatch(/^[a-z_]+:ready:/);
    }
  });
  test("system_info exposes a pulse event source", () => {
    const si = systemConnectors.find((c) => c.id === "system_info")!;
    const sources = si.eventSources!(connectorCtx);
    expect(sources.map((s) => s.id)).toEqual(["system:health"]);
  });
});

describe("defineTool input validation", () => {
  test("rejects invalid input with a clear error", async () => {
    const r = await tool("read_file").run(toolCtx, { path: 42 });
    expect(r.isError).toBe(true);
    expect(resultText(r)).toContain("Invalid input for read_file");
  });
});

describe("filesystem (scratch dir)", () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-fs-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("write → read (offset/limit) → list → search → move → delete", async () => {
    const f = join(dir, "sub", "a.txt");
    const w = await tool("write_file").run(toolCtx, { path: f, content: "line1\nline2 needle\nline3\n" });
    expect(w.isError).toBeUndefined();
    const r = await tool("read_file").run(toolCtx, { path: f, offset: 2, limit: 1 });
    expect(resultText(r)).toContain("2\tline2 needle");
    expect(resultText(r)).toContain("3 lines, showing 2-2 (more: offset=3)");
    const a = await tool("write_file").run(toolCtx, { path: f, content: "line4\n", append: true });
    expect(resultText(a)).toContain("Appended");
    const l = await tool("list_dir").run(toolCtx, { path: join(dir, "sub") });
    expect(resultText(l)).toContain("a.txt");
    const s = await tool("search_files").run(toolCtx, { query: "NEEDLE", path: dir });
    expect(resultText(s)).toContain("a.txt:2:");
    const n = await tool("search_files").run(toolCtx, { query: "a.tx", path: dir, filenamesOnly: true });
    expect(resultText(n)).toContain("a.txt");
    const m = await tool("move_path").run(toolCtx, { from: f, to: join(dir, "b.txt") });
    expect(m.isError).toBeUndefined();
    const no = await tool("write_file").run(toolCtx, { path: join(dir, "b.txt"), content: "x", overwrite: false });
    expect(no.isError).toBe(true);
    const d = await tool("delete_path").run(toolCtx, { path: join(dir, "b.txt") });
    expect(resultText(d)).toContain("Deleted");
    const nonEmpty = await tool("delete_path").run(toolCtx, { path: dir });
    expect(nonEmpty.isError).toBe(true);
    expect(resultText(nonEmpty)).toContain("recursive=true");
  });
  test("refuses protected paths and binary files are detected", async () => {
    for (const p of ["/", "~", "/System/foo", "/etc/hosts"]) {
      const r = await tool("delete_path").run(toolCtx, { path: p });
      expect(r.isError).toBe(true);
      expect(resultText(r)).toContain("protected");
    }
    const w = await tool("write_file").run(toolCtx, { path: "/usr/local/evil", content: "x" });
    expect(w.isError).toBe(true);
    for (const p of ["~/.zshrc", "~/Library/LaunchAgents/evil.plist", "~/.ssh/authorized_keys", join(dir, ".jarvis2", "secret.key")]) {
      const s = await tool("write_file").run({ ...toolCtx, dataDir: join(dir, ".jarvis2") }, { path: p, content: "x" });
      expect(s.isError).toBe(true);
      expect(resultText(s)).toContain("off-limits");
    }
    const b = await tool("read_file").run(toolCtx, { path: "/bin/ls" });
    expect(resultText(b)).toContain("binary file");
  });
  test("missing paths are clear errors", async () => {
    const r = await tool("read_file").run(toolCtx, { path: join(dir, "nope.txt") });
    expect(r.isError).toBe(true);
    expect(resultText(r)).toContain("No such file");
  });
});

describe("shell", () => {
  test("runs a command with cwd + env and reports exit code", async () => {
    const r = await tool("run_command").run(toolCtx, { command: "echo $FOO; pwd", cwd: "/tmp", env: { FOO: "bar" } });
    expect(r.isError).toBe(false);
    expect(resultText(r)).toContain("bar");
    expect(resultText(r)).toMatch(/\/tmp/);
  });
  test("non-zero exit is flagged, timeout kills, forbidden env rejected", async () => {
    const r = await tool("run_command").run(toolCtx, { command: "exit 7" });
    expect(r.isError).toBe(true);
    expect(resultText(r)).toContain("exit 7");
    const t = await tool("run_command").run(toolCtx, { command: "sleep 10", timeoutSec: 1 });
    expect(t.isError).toBe(true);
    expect(resultText(t)).toContain("timed out");
    const e = await tool("run_command").run(toolCtx, { command: "true", env: { PATH: "/x" } });
    expect(e.isError).toBe(true);
    expect(resultText(e)).toContain("cannot be overridden");
    for (const k of ["GIT_EXTERNAL_DIFF", "GIT_CONFIG_COUNT", "JAVA_TOOL_OPTIONS", "PYTHONPATH", "NODE_OPTIONS", "GIT_PAGER"]) {
      const g = await tool("run_command").run(toolCtx, { command: "true", env: { [k]: "/x" } });
      expect(g.isError).toBe(true);
    }
  });
  test("output is capped around 20k chars", async () => {
    const r = await tool("run_command").run(toolCtx, { command: "yes abcdefghij | head -c 300000" });
    expect(resultText(r).length).toBeLessThan(21_000);
    expect(resultText(r)).toContain("chars omitted");
  });
});

describe("live read-only tools (no network, no permission prompts)", () => {
  test("system_info text + json", async () => {
    const r = await tool("system_info").run(toolCtx, { sections: ["memory", "disk", "cpu", "uptime", "host"] });
    const t = resultText(r);
    expect(r.isError).toBeUndefined();
    expect(t).toMatch(/Memory: .* available of .*/);
    expect(t).toMatch(/Disk \//);
    const j = await tool("system_info").run(toolCtx, { sections: ["memory"], format: "json" });
    const v = (j.content[0] as { type: "json"; value: { memory: { totalBytes: number } } }).value;
    expect(v.memory.totalBytes).toBeGreaterThan(1e9);
  });
  test("list_processes finds bun", async () => {
    const r = await tool("list_processes").run(toolCtx, { filter: "bun", limit: 5 });
    expect(resultText(r)).toMatch(/bun/i);
    const k = await tool("kill_process").run(toolCtx, { pid: 1 });
    expect(k.isError).toBe(true);
  });
  test("kill_process refuses the daemon itself and protected processes", async () => {
    const k = await tool("kill_process").run(toolCtx, { pid: process.pid });
    expect(k.isError).toBe(true);
    expect(resultText(k)).toContain("protected");
  });
  test("spotlight_search returns Calculator app", async () => {
    const r = await tool("spotlight_search").run(toolCtx, { query: "Calculator", kind: "app", onlyIn: "/System/Applications", limit: 5 });
    expect(resultText(r)).toContain("Calculator.app");
  });
  test("list_shortcuts runs", async () => {
    const r = await tool("list_shortcuts").run(toolCtx, {});
    expect(r.isError).toBeUndefined();
  });
  test("open_item errors on a missing file without launching anything", async () => {
    const r = await tool("open_item").run(toolCtx, { target: "/definitely/not/here.txt", kind: "path" });
    expect(r.isError).toBe(true);
  });
  test("self tests of binary-only connectors pass", async () => {
    for (const id of ["shell", "filesystem", "process", "clipboard", "system_info", "spotlight", "open", "screenshot", "screen", "shortcuts", "applescript", "notify"]) {
      const c = systemConnectors.find((x) => x.id === id)!;
      const s = await c.selfTest!(connectorCtx);
      expect(`${id}:${s.ok}:${s.detail}`).toMatch(/^[a-z_]+:true:/);
    }
  }, 30_000);
});
