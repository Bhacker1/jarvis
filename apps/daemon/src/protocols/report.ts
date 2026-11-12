// Run reports (roadmap 6c): when `protocol.report` is on, a ≤ 60-word summary
// of the finished run is composed on the fast model (deterministic fallback
// from the log when no provider is ready), stored in protocol_runs.report_text
// and delivered through the Pulse notify path (default channels).
import { DEFAULT_FAST_MODEL, type Protocol, type ProtocolRun } from "@jarvis/shared";
import * as repo from "../db/repo";
import * as mk2 from "../db/repo-mk2";
import { hostLog } from "../core/host";
import * as agentMod from "../agent";

export const REPORT_MAX_WORDS = 60;
const REPORT_TIMEOUT_MS = 20_000;

export function clampWords(text: string, max = REPORT_MAX_WORDS): string {
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  return words.length <= max ? words.join(" ") : `${words.slice(0, max).join(" ")}…`;
}

/** Deterministic report from the run row alone (no model). */
export function composeReportFallback(protocol: Pick<Protocol, "name">, run: ProtocolRun): string {
  const dur = run.startedAt && run.finishedAt ? `${Math.max(1, Math.round((run.finishedAt - run.startedAt) / 1000))}s` : null;
  const steps = run.log.filter((l) => /^step ".+" ok/.test(l.message)).length;
  const failed = run.log.filter((l) => /^step ".+" failed/.test(l.message)).map((l) => l.step).filter(Boolean);
  const parts = [`"${protocol.name}" ${run.status}${dur ? ` in ${dur}` : ""}.`];
  if (steps) parts.push(`${steps} step${steps === 1 ? "" : "s"} ok${failed.length ? `, failed: ${failed.join(", ")}` : ""}.`);
  if (run.error) parts.push(`Error: ${run.error}`);
  else if (run.outputText) parts.push(`Result: ${run.outputText.split("\n").find((l) => l.trim()) ?? ""}`);
  return clampWords(parts.join(" "));
}

/** Model-written report when a provider is ready; otherwise the fallback. Never throws. */
export async function composeReport(protocol: Pick<Protocol, "name" | "goal">, run: ProtocolRun): Promise<string> {
  const fallback = composeReportFallback(protocol, run);
  try {
    const getProvider = (agentMod as Record<string, unknown>).getProvider as (() => { describe(): { ready: boolean }; complete(o: { model?: string; prompt: string; maxTokens?: number; signal?: AbortSignal }): Promise<{ text: string }> }) | undefined;
    const p = typeof getProvider === "function" ? getProvider() : null;
    if (!p || !p.describe().ready) return fallback;
    const model = repo.getSetting<string>("agent.fastModel", DEFAULT_FAST_MODEL);
    const log = run.log.slice(-25).map((l) => `${l.level}${l.step ? ` [${l.step}]` : ""}: ${l.message}`).join("\n").slice(0, 6_000);
    const prompt = [
      `Protocol "${protocol.name}" (${protocol.goal}) just ${run.status}${run.error ? ` with error: ${run.error}` : ""}.`,
      run.outputText ? `Final output:\n${run.outputText.slice(0, 3_000)}` : "",
      `Run log:\n${log}`,
      `Write the report for the owner in at most ${REPORT_MAX_WORDS} words: outcome first, then anything that needs their attention. Plain prose, no preamble, no markdown.`,
    ]
      .filter(Boolean)
      .join("\n\n");
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), REPORT_TIMEOUT_MS);
    try {
      const out = await p.complete({ model, prompt, maxTokens: 200, signal: ctl.signal });
      const text = clampWords(out.text ?? "");
      return text || fallback;
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    hostLog("protocols", "warn", "report composition failed; using fallback", { error: (e as Error)?.message ?? String(e) });
    return fallback;
  }
}

/** Compose, persist and deliver the report. Returns the updated run (or null when it vanished). */
export async function finishReport(protocol: Pick<Protocol, "id" | "name" | "goal">, run: ProtocolRun, opts: { deliver?: boolean } = {}): Promise<ProtocolRun | null> {
  const text = await composeReport(protocol, run);
  const updated = mk2.setProtocolRunReport(run.id, text);
  if (opts.deliver !== false) {
    try {
      const { deliverNotification } = await import("../pulse/engine");
      await deliverNotification({ text, urgency: run.status === "failed" ? "normal" : "low", source: `protocol:${protocol.id}` });
    } catch (e) {
      hostLog("protocols", "warn", "report delivery failed", { error: (e as Error)?.message ?? String(e) });
    }
  }
  return updated;
}
