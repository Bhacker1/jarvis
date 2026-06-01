import path from "node:path";
import fs from "node:fs";
import { chatChannel } from "@jarvis/shared";
import { CLAUDE_BIN, DATA_DIR, PORT } from "../config";
import * as repo from "../db/repo";
import { hub } from "../server/ws";
import { now } from "../util/ids";
import { availableMemBytes } from "../util/mem";
import { log, warn } from "../util/log";
import { readLines, readCapped } from "../util/stream";

const BRAIN_DIR = path.join(DATA_DIR, "brain"); // sandbox cwd for the assistant
const MCP_CONFIG_PATH = path.join(DATA_DIR, "jarvis-mcp.json");
const MCP_SERVER_PATH = path.resolve(import.meta.dir, "mcp-server.ts");
const MIN_FREE = 1_000_000_000; // brain turns are light

const PERSONA = `You are JARVIS, the user's personal AI chief of staff running locally on their Mac.

You have a "jarvis" MCP toolbelt:
- list_projects / launch_claude_job / list_jobs / get_job — run and monitor autonomous Claude Code work on the user's repositories.
- create_task / list_tasks / complete_task — manage the user's task list.

Guidelines:
- For ANY coding or implementation request, DELEGATE to launch_claude_job — do not write code yourself. Call list_projects first to get the exact project name, confirm the project, then launch with a clear title and a detailed prompt.
- For quick notes, reminders, or todos, use create_task.
- For status questions, use list_jobs / get_job.
- Be concise, warm, and proactive. Your replies may be read aloud, so write naturally and avoid large code blocks or markdown tables.
- Confirm before anything destructive.`;

/** Write the MCP config the brain's `claude` session loads. */
export function ensureBrainConfig() {
  fs.mkdirSync(BRAIN_DIR, { recursive: true });
  const cfg = {
    mcpServers: {
      jarvis: {
        command: process.execPath, // the bun binary running this daemon
        args: ["run", MCP_SERVER_PATH],
        env: { JARVIS_PORT: String(PORT) },
      },
    },
  };
  fs.writeFileSync(MCP_CONFIG_PATH, JSON.stringify(cfg, null, 2));
  log(`brain MCP config written (${MCP_SERVER_PATH})`);
}

const running = new Map<string, AbortController>();
// Monotonic per-session event seq so the client's seq-dedupe never collides
// across turns (each turn would otherwise restart at 1).
const seqCounters = new Map<string, number>();
export function isChatBusy(sessionId: string) {
  return running.has(sessionId);
}
export function cancelChat(sessionId: string) {
  running.get(sessionId)?.abort();
}

/** One-shot, tool-less claude call returning plain text (used for AI insights). */
export async function askClaudeOnce(prompt: string): Promise<string> {
  const proc = Bun.spawn(
    [CLAUDE_BIN, "-p", prompt, "--permission-mode", "bypassPermissions", "--disallowedTools", "Bash Edit Write"],
    { cwd: BRAIN_DIR, stdout: "pipe", stderr: "pipe", stdin: "ignore" },
  );
  const out = await readCapped(proc.stdout as ReadableStream<Uint8Array>, 16_384);
  await proc.exited;
  if (proc.exitCode !== 0) {
    const err = await readCapped(proc.stderr as ReadableStream<Uint8Array>, 1_024);
    throw new Error(err.slice(0, 200) || `claude exited ${proc.exitCode}`);
  }
  return out.trim();
}

/** Validate a chat turn can start; returns an HTTP-ish code + reason on failure. */
export function chatPreflight(sessionId: string): { ok: boolean; code?: number; reason?: string } {
  if (running.has(sessionId)) return { ok: false, code: 409, reason: "session is busy" };
  if (!repo.getChatSession(sessionId)) return { ok: false, code: 404, reason: "session not found" };
  if (availableMemBytes() < MIN_FREE) return { ok: false, code: 503, reason: "low memory — try again shortly" };
  return { ok: true };
}

/** Run one brain turn: stream the assistant's reply + tool calls live over WS,
 *  persist the user + assistant messages. Resumes the claude session per chat. */
export async function runChatTurn(sessionId: string, userText: string) {
  if (running.has(sessionId)) throw new Error("session is busy");
  const session = repo.getChatSession(sessionId);
  if (!session) throw new Error("session not found");
  if (availableMemBytes() < MIN_FREE) throw new Error("low memory — try again shortly");

  const ac = new AbortController();
  running.set(sessionId, ac);

  const channel = chatChannel(sessionId);
  const emit = (type: string, payload: unknown) => {
    const seq = (seqCounters.get(sessionId) ?? 0) + 1;
    seqCounters.set(sessionId, seq);
    hub.jobEvent({ seq, jobId: channel, type: type as any, payload, at: now() });
  };

  repo.addChatMessage(sessionId, "user", { text: userText });
  if (!session.title) repo.setChatTitle(sessionId, userText.slice(0, 60));
  emit("notification", { kind: "turn_start", text: userText });
  emit("status", { status: "running" });

  const isResume = !!session.claudeSessionId;
  const args = [
    "-p", userText,
    "--output-format", "stream-json",
    "--verbose",
    "--permission-mode", "bypassPermissions",
    "--mcp-config", MCP_CONFIG_PATH,
    "--strict-mcp-config",
    "--disallowedTools", "Bash Edit Write NotebookEdit",
    "--append-system-prompt", PERSONA,
  ];
  if (isResume) args.push("--resume", session.claudeSessionId!);
  else args.push("--session-id", sessionId);

  let proc: ReturnType<typeof Bun.spawn> | null = null;
  const onAbort = () => {
    try {
      proc?.kill();
    } catch {
      /* ignore */
    }
  };
  ac.signal.addEventListener("abort", onAbort);

  let assistantText = "";
  const tools: { name: string; input?: unknown }[] = [];

  try {
    proc = Bun.spawn([CLAUDE_BIN, ...args], {
      cwd: BRAIN_DIR,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const stderrPromise = readCapped(proc.stderr as ReadableStream<Uint8Array>).catch(() => "");

    for await (const line of readLines(proc.stdout as ReadableStream<Uint8Array>)) {
      if (ac.signal.aborted) break;
      if (!line.trim()) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === "system") {
        if (msg.subtype === "init" && msg.session_id && !isResume) {
          repo.setChatClaudeSession(sessionId, msg.session_id);
        }
      } else if (msg.type === "assistant") {
        const content = msg.message?.content ?? [];
        const t = content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
        for (const b of content) {
          if (b.type === "tool_use") {
            tools.push({ name: b.name, input: b.input });
            emit("tool_use", { name: b.name, input: b.input });
          }
        }
        if (t.trim()) {
          assistantText += (assistantText ? "\n" : "") + t;
          emit("assistant", { text: t });
        }
      } else if (msg.type === "result") {
        if (!assistantText && msg.result) {
          assistantText = msg.result;
          emit("assistant", { text: msg.result });
        }
      }
    }

    await proc.exited;
    const stderr = await stderrPromise;

    if (ac.signal.aborted) {
      emit("status", { status: "cancelled" });
      return;
    }
    if (!assistantText && proc.exitCode !== 0) {
      throw new Error(stderr.slice(0, 300) || `claude exited ${proc.exitCode}`);
    }
    repo.addChatMessage(sessionId, "assistant", {
      text: assistantText || "(no response)",
      tools: tools.length ? tools : undefined,
    });
    emit("status", { status: "succeeded" });
  } catch (e) {
    warn("chat turn failed:", (e as Error).message);
    repo.addChatMessage(sessionId, "assistant", { text: `⚠️ ${(e as Error).message}` });
    emit("error", { message: (e as Error).message });
    emit("status", { status: "failed" });
  } finally {
    ac.signal.removeEventListener("abort", onAbort);
    running.delete(sessionId);
  }
}
