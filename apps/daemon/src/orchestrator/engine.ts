import type { Job, JobEvent, JobEventType, JobStatus } from "@jarvis/shared";
import { CLAUDE_BIN } from "../config";
import * as repo from "../db/repo";
import { hub } from "../server/ws";
import { sendPushToAll } from "../push";
import { now } from "../util/ids";
import { log, warn } from "../util/log";
import { ingestJobEvent } from "./progress-tracker";
import { createWorktree, captureDiff, currentBranch } from "./worktree";

/** Follow-up text queued for a job's next (resume) turn. */
const pendingInput = new Map<string, string>();
export function queueInput(jobId: string, text: string) {
  pendingInput.set(jobId, text);
}

/** Split a byte stream into newline-delimited strings. */
async function* readLines(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        yield buf.slice(0, idx);
        buf = buf.slice(idx + 1);
      }
      // Guard against a pathological newline-less stream exhausting memory.
      if (buf.length > 8_000_000) {
        yield buf;
        buf = "";
      }
    }
    if (buf.trim()) yield buf;
  } finally {
    reader.releaseLock();
  }
}

/** Drain a stream fully (so no FD leaks) but keep at most `maxBytes` in memory. */
async function readCapped(stream: ReadableStream<Uint8Array>, maxBytes = 131_072): Promise<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (out.length < maxBytes) out += dec.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return out.length > maxBytes ? out.slice(0, maxBytes) : out;
}

/**
 * Run one turn of a Claude Code job (initial prompt, or a resume turn when the
 * user replies). Streams every event to subscribers + persists it, then
 * captures the diff. Never throws — failures are recorded on the job.
 */
export async function runJobTurn(jobId: string, signal: AbortSignal) {
  const job = repo.getJob(jobId);
  if (!job) return;
  const project = repo.getProject(job.projectId);
  if (!project) {
    repo.updateJob(jobId, { status: "failed", error: "project not found", finishedAt: now() });
    return;
  }

  let seq = repo.maxSeq(jobId);
  const emit = (type: JobEventType, payload: unknown) => {
    seq += 1;
    const ev: JobEvent = { seq, jobId, type, payload, at: now() };
    repo.insertJobEvent(ev);
    hub.jobEvent(ev);
    ingestJobEvent(ev);
  };
  const setStatus = (status: JobStatus, patch: Partial<Job> = {}) => {
    repo.updateJob(jobId, { status, ...(patch as Record<string, unknown>) });
    emit("status", { status });
    hub.global("job_status", { jobId, status, title: job.title });
  };

  const isResume = !!job.sessionId;
  setStatus("running", { startedAt: job.startedAt ?? now() });

  // Ensure an isolated worktree exists.
  let worktreePath = job.worktreePath;
  let baseSha = job.baseSha;
  let branch = job.branch;
  if (!worktreePath) {
    try {
      const base = await currentBranch(project.path);
      const wt = await createWorktree(project.path, jobId, base);
      worktreePath = wt.path;
      branch = wt.branch;
      baseSha = wt.baseSha;
      repo.updateJob(jobId, {
        worktreePath,
        branch,
        baseBranch: base,
        baseSha,
      });
      emit("system", { note: `worktree ${wt.branch} from ${base} @ ${wt.baseSha.slice(0, 8)}` });
    } catch (e) {
      setStatus("failed", { error: `worktree: ${(e as Error).message}`, finishedAt: now() });
      await sendPushToAll({ title: "JARVIS job failed", body: job.title, url: `/code/detail/?id=${jobId}` });
      return;
    }
  }

  // Compose the prompt for this turn.
  const followUp = pendingInput.get(jobId);
  pendingInput.delete(jobId);
  const promptText = isResume ? followUp ?? "Please continue." : job.prompt;
  emit("notification", { kind: "turn_start", text: promptText, resume: isResume });

  const args = [
    "-p", promptText,
    "--output-format", "stream-json",
    "--verbose",
    "--permission-mode", job.permissionMode,
  ];
  if (job.model) args.push("--model", job.model);
  args.push(...jobArgs());
  if (isResume && job.sessionId) args.push("--resume", job.sessionId);
  else args.push("--session-id", jobId);

  let resultMsg: any = null;
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  const onAbort = () => {
    try {
      proc?.kill();
    } catch {
      /* ignore */
    }
  };
  signal.addEventListener("abort", onAbort);

  try {
    proc = Bun.spawn([CLAUDE_BIN, ...args], {
      cwd: worktreePath,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });

    // Drain stderr concurrently (bounded) so it never blocks/leaks regardless
    // of how the stdout loop exits.
    const stderrPromise = readCapped(proc.stderr as ReadableStream<Uint8Array>).catch(() => "");

    for await (const line of readLines(proc.stdout as ReadableStream<Uint8Array>)) {
      if (signal.aborted) break;
      if (!line.trim()) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        emit("system", { raw: line });
        continue;
      }
      switch (msg.type) {
        case "system": {
          if (msg.subtype === "init") {
            if (msg.session_id) repo.updateJob(jobId, { sessionId: msg.session_id });
            if (msg.apiKeySource) repo.setSetting("apiKeySource", msg.apiKeySource);
          }
          emit("system", {
            subtype: msg.subtype,
            session_id: msg.session_id,
            model: msg.model,
            apiKeySource: msg.apiKeySource,
            tools: Array.isArray(msg.tools) ? msg.tools.length : undefined,
          });
          break;
        }
        case "assistant": {
          const content = msg.message?.content ?? [];
          const text = content
            .filter((b: any) => b.type === "text")
            .map((b: any) => b.text)
            .join("");
          for (const b of content) {
            if (b.type === "tool_use") {
              emit("tool_use", { id: b.id, name: b.name, input: b.input, parentToolUseId: msg.parent_tool_use_id ?? null });
            }
          }
          if (text.trim()) emit("assistant", { text });
          break;
        }
        case "user": {
          const content = msg.message?.content ?? [];
          for (const b of content) {
            if (b.type === "tool_result") {
              emit("tool_result", {
                toolUseId: b.tool_use_id,
                isError: b.is_error ?? false,
                content: typeof b.content === "string" ? b.content : b.content,
              });
            }
          }
          break;
        }
        case "result": {
          resultMsg = msg;
          break;
        }
        default:
          emit("system", { passthrough: msg.type });
      }
    }

    await proc.exited;
    const code = proc.exitCode ?? 0;
    const stderr = await stderrPromise;

    if (signal.aborted) {
      setStatus("cancelled", { finishedAt: now() });
      await sendPushToAll({ title: "JARVIS job cancelled", body: job.title, url: `/code/detail/?id=${jobId}` });
      return;
    }

    if (!resultMsg && code !== 0) {
      setStatus("failed", { error: stderr.slice(0, 4000) || `claude exited ${code}`, finishedAt: now() });
      emit("error", { code, stderr: stderr.slice(0, 4000) });
      await sendPushToAll({ title: "JARVIS job failed", body: job.title, url: `/code/detail/?id=${jobId}` });
      return;
    }

    // Capture the diff produced in the worktree.
    try {
      const files = await captureDiff(worktreePath!, baseSha!);
      repo.replaceDiffs(jobId, files);
      emit("system", { diff: { files: files.length } });
    } catch (e) {
      warn("captureDiff failed", (e as Error).message);
    }

    // A clean exit (code 0) with no result message counts as success.
    const isError = resultMsg ? !!(resultMsg.is_error || resultMsg.subtype !== "success") : false;
    emit("result", {
      subtype: resultMsg?.subtype,
      isError,
      durationMs: resultMsg?.duration_ms,
      numTurns: resultMsg?.num_turns,
      totalCostUsd: resultMsg?.total_cost_usd,
      resultText: resultMsg?.result,
    });
    setStatus(isError ? "failed" : "succeeded", {
      finishedAt: now(),
      numTurns: resultMsg?.num_turns ?? null,
      totalCostUsd: resultMsg?.total_cost_usd ?? null,
      error: isError ? String(resultMsg?.result ?? "error").slice(0, 4000) : null,
    });
    await sendPushToAll({
      title: isError ? "JARVIS job failed" : "JARVIS job finished",
      body: job.title,
      url: `/code/detail/?id=${jobId}`,
      tag: jobId,
    });
    log(`job ${jobId.slice(0, 8)} ${isError ? "failed" : "done"} (${resultMsg?.num_turns ?? 0} turns)`);
  } catch (e) {
    setStatus("failed", { error: (e as Error).message, finishedAt: now() });
    emit("error", { message: (e as Error).message });
    await sendPushToAll({ title: "JARVIS job failed", body: job.title, url: `/code/detail/?id=${jobId}` });
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}


// ── Lead + crew ──────────────────────────────────────────────────────────────
// jobs.team = { enabled, workerModel, workerEffort }. When enabled, the job's
// main session (jobs.defaultModel, e.g. Fable) acts as chief engineer and
// reviewer: it plans, delegates all implementation to "coder" sub-agents on a
// cheaper model, then reviews their diffs and sends fixes back. Saves the lead
// model's tokens for reasoning and review instead of bulk file editing.
type TeamSettings = { enabled?: boolean; workerModel?: string; workerEffort?: string };

export const LEAD_PROMPT = `You are the chief engineer and reviewer on this job. You do NOT write or edit code yourself.

How to work:
1. Read just enough of the codebase to plan. Break the task into well-scoped pieces.
2. Delegate every piece of implementation to the "coder" sub-agent (Agent/Task tool, subagent_type "coder"). Give each one a precise brief: files, expected behaviour, constraints, how to verify. Run independent pieces in parallel.
3. When a coder reports back, review its work critically: read the actual diff (git diff), check correctness, edge cases, style, security, and that nothing outside scope changed. Do not trust its summary alone.
4. If anything is wrong or missing, send it back to a coder with specific review notes. Repeat until you would approve it.
5. Finally, have a coder run the tests, typecheck and build, review the results yourself, and write the final summary: what changed, what was verified, what remains untested.

Your own direct actions are limited to reading files, running git diff/status/log and read-only commands. All edits and long-running commands go through coders.`;

export const CODER_PROMPT = `You are a senior engineer implementing one piece of a larger job under a chief reviewer. Do exactly the brief you were given: edit the files, keep changes minimal and in the codebase's existing style, and verify (tests/typecheck) where the brief says. Do not commit. Report back concisely: files changed, what you did, how you verified it, and anything you were unsure of.`;

// Appended to every job (solo or lead). Cuts wasted turns and tokens without
// limiting reasoning: think as hard as needed, but read, verify and report lean.
export const LEAN_PROMPT = `Work efficiently. Think as carefully as the problem needs, but spend no tokens on busywork:
- Explore narrowly: grep/search for the symbols you need and read the relevant ranges, not whole large files or the whole repo.
- Do exactly the brief. No extras, refactors, docs, scripts or features it did not ask for.
- Verify proportionately: typecheck the packages you touched and run the tests for the touched area. Run the full daemon suite once at the end only if you changed shared code. Never re-run checks that already passed on unchanged code.
- Do not run the Control Center production build (pnpm build); JARVIS builds it after merge. Its typecheck is enough.
- Known pre-existing failures you may ignore: agent/__tests__/token-diet.test.ts and packages/shared models.test.ts.
- Do not commit. Finish with a short report (max ~15 lines): files changed, what you verified and the result, open doubts.`;

/** Extra CLI args for every job: optional effort, team crew, lean rules. */
export function jobArgs(): string[] {
  const out: string[] = [];
  const effort = repo.getSetting<string | null>("jobs.effort", null);
  if (effort) out.push("--effort", effort);
  const team = teamArgs();
  if (team.length) return [...out, ...team.slice(0, -1), `${team[team.length - 1]}\n\n${LEAN_PROMPT}`];
  return [...out, "--append-system-prompt", LEAN_PROMPT];
}

export function teamArgs(): string[] {
  const t = repo.getSetting<TeamSettings | null>("jobs.team", null);
  if (!t?.enabled) return [];
  const coder: Record<string, string> = {
    description: "Implements a scoped coding task (edits files, runs tests) and reports back for review.",
    prompt: CODER_PROMPT,
    model: t.workerModel || "claude-opus-5-5",
  };
  if (t.workerEffort) coder.effort = t.workerEffort;
  return ["--agents", JSON.stringify({ coder }), "--append-system-prompt", LEAD_PROMPT];
}
