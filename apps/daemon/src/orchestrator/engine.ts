import type { Job, JobEvent, JobEventType, JobStatus } from "@jarvis/shared";
import { CLAUDE_BIN } from "../config";
import * as repo from "../db/repo";
import { hub } from "../server/ws";
import { sendPushToAll } from "../push";
import { now } from "../util/ids";
import { log, warn } from "../util/log";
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
              emit("tool_use", { id: b.id, name: b.name, input: b.input });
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
