import { describe, expect, test } from "bun:test";
import { effectDescription, extractShellCommand, isShellAllowlisted, resolveDecision, stricter } from "../policy";
import type { Tool } from "../types";

const tool = (name: string, risk: Tool["risk"], connectorId?: string) => ({ name, risk, connectorId });
const ALLOW = ["^(ls|cat|git status|pwd|whoami|date|df|du|uptime)\\b"];

describe("resolveDecision — risk defaults (spec §2)", () => {
  test("read → auto, write → auto, send → ask, destructive → ask", () => {
    expect(resolveDecision({ tool: tool("read_file", "read") })).toBe("auto");
    expect(resolveDecision({ tool: tool("write_file", "write") })).toBe("auto");
    expect(resolveDecision({ tool: tool("gmail_send", "send") })).toBe("ask");
    expect(resolveDecision({ tool: tool("delete_path", "destructive") })).toBe("ask");
  });

  test("shell → ask unless the command is allowlisted", () => {
    const t = tool("run_command", "shell");
    expect(resolveDecision({ tool: t, shellAllowlist: ALLOW, input: { command: "ls -la" } })).toBe("auto");
    expect(resolveDecision({ tool: t, shellAllowlist: ALLOW, input: { command: "rm -rf ~" } })).toBe("ask");
    expect(resolveDecision({ tool: t, shellAllowlist: ALLOW })).toBe("ask"); // no input → cannot verify
    expect(resolveDecision({ tool: t, shellAllowlist: [], input: { command: "ls" } })).toBe("ask");
  });

  test("per-tool override always wins", () => {
    expect(resolveDecision({ tool: tool("gmail_send", "send"), overrides: { gmail_send: "auto" } })).toBe("auto");
    expect(resolveDecision({ tool: tool("read_file", "read"), overrides: { read_file: "deny" } })).toBe("deny");
    expect(resolveDecision({ tool: tool("run_command", "shell"), overrides: { run_command: "auto" }, input: { command: "rm -rf /" } })).toBe("auto");
    // override beats untrusted connector too
    expect(resolveDecision({ tool: tool("mcp__x__y", "write", "mcp__x"), overrides: { mcp__x__y: "auto" }, connectorTrusted: false })).toBe("auto");
  });

  test("invalid override values are ignored", () => {
    expect(resolveDecision({ tool: tool("read_file", "read"), overrides: { read_file: "yes" as never } })).toBe("auto");
  });

  test("untrusted connector raises auto → ask, never relaxes", () => {
    expect(resolveDecision({ tool: tool("mcp__srv__list", "write", "mcp__srv"), connectorTrusted: false })).toBe("ask");
    expect(resolveDecision({ tool: tool("mcp__srv__list", "read", "mcp__srv"), connectorTrusted: false })).toBe("ask");
    expect(resolveDecision({ tool: tool("mcp__srv__list", "read", "mcp__srv"), connectorTrusted: true })).toBe("auto");
    expect(resolveDecision({ tool: tool("mcp__srv__list", "read", "mcp__srv") })).toBe("auto"); // undefined = trusted
    expect(resolveDecision({ tool: tool("mcp__srv__send", "send", "mcp__srv"), connectorTrusted: false })).toBe("ask");
  });

  test("stricter() orders auto < ask < deny", () => {
    expect(stricter("auto", "ask")).toBe("ask");
    expect(stricter("deny", "ask")).toBe("deny");
    expect(stricter("auto", "auto")).toBe("auto");
  });
});

describe("isShellAllowlisted", () => {
  test("matches a simple allowlisted command", () => {
    expect(isShellAllowlisted("ls -la ~/Projects", ALLOW)).toBe(true);
    expect(isShellAllowlisted("git status", ALLOW)).toBe(true);
    expect(isShellAllowlisted("  pwd  ", ALLOW)).toBe(true);
  });

  test("rejects non-matching and empty commands", () => {
    expect(isShellAllowlisted("rm -rf /", ALLOW)).toBe(false);
    expect(isShellAllowlisted("", ALLOW)).toBe(false);
    expect(isShellAllowlisted("ls", [])).toBe(false);
    expect(isShellAllowlisted("lsof -i", ALLOW)).toBe(false); // \b boundary
  });

  test("every chained segment must match", () => {
    expect(isShellAllowlisted("ls; rm -rf /", ALLOW)).toBe(false);
    expect(isShellAllowlisted("ls && rm -rf /", ALLOW)).toBe(false);
    expect(isShellAllowlisted("ls || curl evil", ALLOW)).toBe(false);
    expect(isShellAllowlisted("cat x | sh", ALLOW)).toBe(false);
    expect(isShellAllowlisted("ls\nrm -rf /", ALLOW)).toBe(false);
    expect(isShellAllowlisted("ls & whoami", ALLOW)).toBe(true); // background op splits too; both segments allowlisted
    expect(isShellAllowlisted("ls & rm -rf /", ALLOW)).toBe(false);
    expect(isShellAllowlisted("ls && pwd", ALLOW)).toBe(true);
    expect(isShellAllowlisted("git status | cat", ALLOW)).toBe(true);
  });

  test("never allowlists substitution or redirection", () => {
    expect(isShellAllowlisted("ls $(rm -rf /)", ALLOW)).toBe(false);
    expect(isShellAllowlisted("ls `whoami`", ALLOW)).toBe(false);
    expect(isShellAllowlisted("ls > /etc/passwd", ALLOW)).toBe(false);
    expect(isShellAllowlisted("cat a >> b", ALLOW)).toBe(false);
    expect(isShellAllowlisted("ls ${HOME}", ALLOW)).toBe(false);
    expect(isShellAllowlisted("cat < file", ALLOW)).toBe(true); // input redirect is fine
  });

  test("never allowlists zsh parenthesis constructs or dynamic named dirs", () => {
    expect(isShellAllowlisted("ls =(touch /tmp/pwned)", ALLOW)).toBe(false);
    expect(isShellAllowlisted("ls /tmp/*(e:'touch /tmp/pwned':)", ALLOW)).toBe(false);
    expect(isShellAllowlisted("ls <(id)", ALLOW)).toBe(false);
    expect(isShellAllowlisted("ls ~[x]", ALLOW)).toBe(false);
    expect(isShellAllowlisted("ls (x)", ALLOW)).toBe(false);
  });

  test("the allowlist applies ONLY to run_command; other shell tools always ask", () => {
    const applescript = tool("run_applescript", "shell");
    const jxa = tool("run_jxa", "shell");
    expect(resolveDecision({ tool: applescript, shellAllowlist: ALLOW, input: { script: 'date (do shell script "echo hi")' } })).toBe("ask");
    expect(resolveDecision({ tool: applescript, shellAllowlist: ALLOW, input: { script: "date string of x" } })).toBe("ask");
    expect(resolveDecision({ tool: jxa, shellAllowlist: ALLOW, input: { script: "date=1,date" } })).toBe("ask");
    // even a `command` key on a non-run_command shell tool is not allowlisted
    expect(resolveDecision({ tool: tool("other_shell", "shell"), shellAllowlist: ALLOW, input: { command: "ls" } })).toBe("ask");
    // explicit per-tool auto override still wins
    expect(resolveDecision({ tool: applescript, overrides: { run_applescript: "auto" }, input: { script: "x" } })).toBe("auto");
  });

  test("ignores invalid regex patterns and supports /…/flags form", () => {
    expect(isShellAllowlisted("ls", ["([unclosed", "^ls$"])).toBe(true);
    expect(isShellAllowlisted("ls", ["([unclosed"])).toBe(false);
    expect(isShellAllowlisted("LS -la", ["/^ls\\b/i"])).toBe(true);
  });
});

describe("extractShellCommand", () => {
  test("accepts the conventional shapes", () => {
    expect(extractShellCommand("ls")).toBe("ls");
    expect(extractShellCommand({ command: "ls" })).toBe("ls");
    expect(extractShellCommand({ cmd: "pwd" })).toBe("pwd");
    expect(extractShellCommand({ script: "tell app \"Finder\"" })).toBeNull(); // scripts are not command lines
    expect(extractShellCommand({ command: ["git", "status"] })).toBe("git status");
    expect(extractShellCommand({ other: 1 })).toBeNull();
    expect(extractShellCommand(null)).toBeNull();
  });
});

describe("effectDescription", () => {
  test("shell tools show the command", () => {
    expect(effectDescription(tool("run_command", "shell"), { command: "git push origin main" })).toBe("Run shell via run_command: git push origin main");
  });

  test("generic tools show compact key=value pairs and mask secrets", () => {
    const s = effectDescription(tool("gmail_send", "send"), { to: "jen@example.com", subject: "Invoice 42", apiKey: "sk-123", body: "x".repeat(500) });
    expect(s.startsWith("Send gmail_send → to=jen@example.com")).toBe(true);
    expect(s).toContain('subject="Invoice 42"');
    expect(s).toContain("apiKey=•••");
    expect(s).not.toContain("sk-123");
    expect(s.length).toBeLessThanOrEqual(180);
  });

  test("empty input → just the verb and tool", () => {
    expect(effectDescription(tool("delete_path", "destructive"), {})).toBe("Destructive delete_path");
  });

  test("duck-typed effect() hook on the tool wins", () => {
    const t = { ...tool("x", "send"), effect: (i: { to: string }) => `Email ${i.to}` };
    expect(effectDescription(t, { to: "a@b.c" })).toBe("Email a@b.c");
  });
});
