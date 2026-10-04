// Protocol runner (MK2-SPEC §8): executes toolchain and script protocols as
// persisted `protocol_runs`, one run per protocol at a time, cancellable.
//
//   toolchain: each step's input is templated against the outputs so far
//              ({{steps.<id>.output}}, {{event.*}}, {{now}}) and executed via
//              the agent module's policy-applying executor — so a protocol
//              with policy "auto" still creates approvals for "ask" tools.
//              `{id, agent:{goal}}` steps run a bounded agent sub-turn.
//   script:    <dataDir>/protocols/<id>/index.ts under `bun run` with a scoped
//              internal token (see ./script.ts).
//
// Every transition is broadcast on WS global `protocol_run`, mirrored on the
// internal bus, and the final state is emitted as a Pulse event
// (`protocol.finished` | `protocol.failed`).
import type { Actor, ToolResult } from "@jarvis/core";
import { renderDeep, type TemplateScope } from "@jarvis/core";
import type { Protocol, ProtocolDryRun, ProtocolRollbackResult, ProtocolRun, ProtocolStep, ProtocolUndoStep } from "@jarvis/shared";
import * as mk2 from "../db/repo-mk2";
import { bus } from "../core/bus";
import { emitEvent, hostLog } from "../core/host";
import { hub } from "../server/ws";
// The agent module is built concurrently; resolve its functions lazily + defensively.
import * as agentMod from "../agent";
import { DEFAULT_SCRIPT_TIMEOUT_MS, prepareScriptDir, runScript, scriptEnv } from "./script";
import { finishReport } from "./report";

const SCOPE = "protocols";
const OUTPUT_CAP = 50_000;
const STEP_CONTEXT_CAP = 8_000;

// ---------------------------------------------------------------------------
// injectable dependencies (tests)
// ---------------------------------------------------------------------------

export type ExecuteToolFn = (
  name: string,
  input: unknown,
  actor: Actor,
  channel?: string,
  opts?: { signal?: AbortSignal },
) => Promise<ToolResult & { approvalId?: string }>;

export interface AgentTurnRequest {
  conversationId: string;
  input: { text: string };
  channel: string;
  actor: Actor;
  maxIterations: number;
  signal?: AbortSignal;
}
export type RunAgentTurnFn = (opts: AgentTurnRequest) => Promise<{ status: string; text: string; error?: string }>;

let executorOverride: ExecuteToolFn | null = null;
let agentTurnOverride: RunAgentTurnFn | null = null;

/** Tests inject a fake tool executor (null restores the agent module's). */
export function setExecutorForTests(fn: ExecuteToolFn | null): void {
  executorOverride = fn;
}
/** Tests inject a fake agent sub-turn (null restores the agent module's). */
export function setAgentTurnForTests(fn: RunAgentTurnFn | null): void {
  agentTurnOverride = fn;
}

type AnyModule = Record<string, unknown>;

function getExecutor(): ExecuteToolFn {
  if (executorOverride) return executorOverride;
  const fn = (agentMod as AnyModule).executeTool;
  if (typeof fn === "function") return fn as ExecuteToolFn;
  return async (name) => ({
    content: [{ type: "text", text: `Tool "${name}" cannot run: the agent module has not started.` }],
    isError: true,
    summary: "agent module not available",
  });
}

function getAgentTurn(): RunAgentTurnFn {
  if (agentTurnOverride) return agentTurnOverride;
  const fn = (agentMod as AnyModule).runAgentTurn;
  if (typeof fn === "function") return fn as RunAgentTurnFn;
  return async () => ({ status: "failed", text: "", error: "the agent module has not started" });
}

// ---------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------

export class ProtocolNotFoundError extends Error {
  readonly status = 404 as const;
  constructor(public readonly protocolId: string) {
    super(`protocol ${protocolId} not found`);
    this.name = "ProtocolNotFoundError";
  }
}

export class ProtocolBusyError extends Error {
  readonly status = 409 as const;
  constructor(public readonly protocolId: string, public readonly runId: string) {
    super(`protocol ${protocolId} is already running (run ${runId})`);
    this.name = "ProtocolBusyError";
  }
}

export class ProtocolStateError extends Error {
  readonly status = 409 as const;
  constructor(public readonly protocolId: string, message: string) {
    super(message);
    this.name = "ProtocolStateError";
  }
}

// ---------------------------------------------------------------------------
// templating
// ---------------------------------------------------------------------------

export interface StepOutput {
  output: string;
  json?: unknown;
  isError?: boolean;
  summary?: string;
}

export interface RunScope extends TemplateScope {
  steps: Record<string, StepOutput>;
  event?: unknown;
  now: string;
  protocol?: { id: string; name: string };
}

export function buildScope(outputs: Record<string, StepOutput>, event: unknown, now: Date | string = new Date(), protocol?: Pick<Protocol, "id" | "name">): RunScope {
  return {
    steps: outputs,
    event,
    now: now instanceof Date ? now.toISOString() : now,
    ...(protocol ? { protocol: { id: protocol.id, name: protocol.name } } : {}),
  };
}

/** Resolve a tool step's templated input against the scope (pure). */
export function resolveStepInput(input: unknown, scope: RunScope): unknown {
  return renderDeep(input ?? {}, scope);
}

/** Flatten a ToolResult into text (+ the first JSON block's value). */
export function flattenToolResult(result: ToolResult | null | undefined): { text: string; json?: unknown } {
  let json: unknown;
  const parts: string[] = [];
  for (const c of result?.content ?? []) {
    if (c.type === "text") parts.push(c.text);
    else if (c.type === "json") {
      if (json === undefined) json = c.value;
      try {
        parts.push(JSON.stringify(c.value));
      } catch {
        parts.push(String(c.value));
      }
    } else if (c.type === "image") parts.push("[image]");
  }
  let text = parts.join("\n");
  if (text.length > OUTPUT_CAP) text = `${text.slice(0, OUTPUT_CAP)}\n…(${text.length - OUTPUT_CAP} more chars truncated)`;
  return { text, json };
}

const isAgentStep = (s: ProtocolStep): s is Extract<ProtocolStep, { agent: unknown }> => "agent" in s && !!(s as { agent?: unknown }).agent;

// ---------------------------------------------------------------------------
// run registry (one active run per protocol)
// ---------------------------------------------------------------------------

interface ActiveRun {
  runId: string;
  protocolId: string;
  controller: AbortController;
  done: Promise<ProtocolRun>;
  startedAt: number;
}

const active = new Map<string, ActiveRun>(); // protocolId → run
const byRun = new Map<string, ActiveRun>(); // runId → run

export function isRunning(protocolId: string): boolean {
  return active.has(protocolId);
}

export function activeRunFor(protocolId: string): { runId: string; startedAt: number } | null {
  const a = active.get(protocolId);
  return a ? { runId: a.runId, startedAt: a.startedAt } : null;
}

export function activeRuns(): { protocolId: string; runId: string; startedAt: number }[] {
  return [...active.values()].map((a) => ({ protocolId: a.protocolId, runId: a.runId, startedAt: a.startedAt }));
}

/** Abort a running run. Returns false when no such run is active. */
export function cancelRun(runId: string): boolean {
  const a = byRun.get(runId);
  if (!a) return false;
  a.controller.abort();
  return true;
}

/** Abort every active run (shutdown). Resolves when they have all settled. */
export async function cancelAll(reason = "daemon shutting down"): Promise<number> {
  const runs = [...active.values()];
  for (const a of runs) a.controller.abort(reason);
  await Promise.allSettled(runs.map((a) => a.done));
  return runs.length;
}

// ---------------------------------------------------------------------------
// broadcasting
// ---------------------------------------------------------------------------

function publishRun(run: ProtocolRun | null): void {
  if (!run) return;
  try {
    hub.global("protocol_run", run);
  } catch (e) {
    hostLog(SCOPE, "warn", "ws broadcast failed", { error: e });
  }
  try {
    bus.emit("protocol_run", { protocolId: run.protocolId, runId: run.id, status: run.status, error: run.error ?? null });
  } catch {
    /* listeners never break the runner */
  }
}

/** Max protocol→protocol hops: an event-triggered run whose trigger was itself a protocol event is one hop; stop at this depth. */
export const MAX_PROTOCOL_CHAIN_DEPTH = 3;

/** Depth of the protocol→protocol chain that produced `event` (0 for events not emitted by a run). */
export function chainDepthOf(event: { type: string; data?: unknown } | undefined | null): number {
  if (!event || !event.type.startsWith("protocol.")) return 0;
  const d = (event.data as { chainDepth?: unknown } | undefined)?.chainDepth;
  return typeof d === "number" && Number.isFinite(d) && d > 0 ? Math.floor(d) : 1;
}

function emitFinished(protocol: Protocol, run: ProtocolRun, triggerEvent?: unknown): void {
  if (run.status !== "succeeded" && run.status !== "failed") return;
  const ok = run.status === "succeeded";
  // How many protocol→protocol hops led here (scheduler caps the chain).
  const src = triggerEvent && typeof triggerEvent === "object" && typeof (triggerEvent as { type?: unknown }).type === "string" ? (triggerEvent as { type: string; data?: unknown }) : null;
  const chainDepth = chainDepthOf(src) + 1;
  try {
    emitEvent(
      {
        type: ok ? "protocol.finished" : "protocol.failed",
        title: ok ? `Protocol "${protocol.name}" finished` : `Protocol "${protocol.name}" failed`,
        source: "protocols",
        urgency: ok ? "low" : "normal",
        fingerprint: `protocol.${run.status}:${run.id}`,
        data: {
          protocolId: protocol.id,
          protocolName: protocol.name,
          runId: run.id,
          chainDepth,
          status: run.status,
          trigger: run.trigger,
          error: run.error ?? null,
          output: run.outputText ? run.outputText.slice(0, 1_000) : null,
          durationMs: run.startedAt && run.finishedAt ? run.finishedAt - run.startedAt : null,
        },
      },
      SCOPE,
    );
  } catch (e) {
    hostLog(SCOPE, "warn", "could not emit protocol event", { error: e });
  }
}

function logEntry(runId: string, level: "debug" | "info" | "warn" | "error", message: string, extra: { step?: string; data?: unknown } = {}): void {
  try {
    mk2.appendProtocolRunLog(runId, { level, message, ...(extra.step ? { step: extra.step } : {}), ...(extra.data !== undefined ? { data: extra.data } : {}) });
  } catch (e) {
    hostLog(SCOPE, "warn", "appendProtocolRunLog failed", { error: e, runId });
  }
}

/** Small, JSON-safe snapshot of a step input for the run log. */
function snapshot(v: unknown, cap = 2_000): unknown {
  try {
    const s = JSON.stringify(v);
    if (s === undefined) return null;
    return s.length > cap ? `${s.slice(0, cap)}…(${s.length - cap} more)` : JSON.parse(s);
  } catch {
    return String(v).slice(0, cap);
  }
}

// ---------------------------------------------------------------------------
// starting runs
// ---------------------------------------------------------------------------

export interface StartRunOptions {
  /** "manual" | "cron" | "interval" | "event:<type>" | "agent" */
  trigger?: string;
  event?: unknown;
  actor?: Actor;
}

export interface StartedRun {
  run: ProtocolRun;
  done: Promise<ProtocolRun>;
}

function loadProtocol(protocolOrId: Protocol | string): Protocol {
  if (typeof protocolOrId !== "string") return protocolOrId;
  const p = mk2.getProtocol(protocolOrId);
  if (!p) throw new ProtocolNotFoundError(protocolOrId);
  return p;
}

/**
 * Create a run, start executing it in the background and return immediately.
 * Throws ProtocolNotFoundError / ProtocolBusyError (409) / ProtocolStateError.
 */
export function startRun(protocolOrId: Protocol | string, opts: StartRunOptions = {}): StartedRun {
  const protocol = loadProtocol(protocolOrId);
  const existing = active.get(protocol.id);
  if (existing) throw new ProtocolBusyError(protocol.id, existing.runId);
  if (protocol.status === "archived") throw new ProtocolStateError(protocol.id, `protocol "${protocol.name}" is archived; restore it before running`);

  const trigger = opts.trigger ?? "manual";
  const controller = new AbortController();
  const run = mk2.createProtocolRun({ protocolId: protocol.id, trigger });
  publishRun(run);

  const entry: ActiveRun = { runId: run.id, protocolId: protocol.id, controller, startedAt: Date.now(), done: Promise.resolve(run) };
  active.set(protocol.id, entry);
  byRun.set(run.id, entry);

  entry.done = execute(protocol, run.id, trigger, opts, controller).finally(() => {
    if (active.get(protocol.id)?.runId === run.id) active.delete(protocol.id);
    byRun.delete(run.id);
  });
  // Never let an unobserved rejection escape (execute() itself should not reject).
  entry.done.catch(() => {});
  return { run, done: entry.done };
}

/** Run a protocol to completion. */
export async function runProtocol(protocolOrId: Protocol | string, opts: StartRunOptions = {}): Promise<ProtocolRun> {
  return startRun(protocolOrId, opts).done;
}

/** Wait for an active run up to `ms`; resolves with the current run row either way. */
export async function waitForRun(runId: string, ms: number): Promise<ProtocolRun | null> {
  const a = byRun.get(runId);
  if (!a) return mk2.getProtocolRun(runId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, ms));
  });
  try {
    const r = await Promise.race([a.done, timeout]);
    return r ?? mk2.getProtocolRun(runId);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// execution
// ---------------------------------------------------------------------------

async function execute(protocol: Protocol, runId: string, trigger: string, opts: StartRunOptions, controller: AbortController): Promise<ProtocolRun> {
  const signal = controller.signal;
  const actor: Actor = opts.actor ?? { kind: "protocol", protocolId: protocol.id, runId };
  let run = mk2.startProtocolRun(runId) ?? mk2.getProtocolRun(runId)!;
  publishRun(run);
  logEntry(runId, "info", `run started (${trigger}) — ${protocol.kind} "${protocol.name}"`, {
    data: opts.event !== undefined ? { event: snapshot(opts.event, 1_000) } : undefined,
  });

  let outcome: { status: "succeeded" | "failed" | "cancelled"; outputText?: string | null; error?: string | null };
  try {
    if (protocol.kind === "script" || protocol.definition.kind === "script") {
      outcome = await executeScript(protocol, runId, opts.event, signal);
    } else {
      outcome = await executeToolchain(protocol, runId, actor, opts.event, signal);
    }
  } catch (e) {
    const message = (e as Error)?.message ?? String(e);
    hostLog(SCOPE, "error", `run ${runId} crashed`, { error: message, protocolId: protocol.id });
    logEntry(runId, "error", `run crashed: ${message}`);
    outcome = signal.aborted ? { status: "cancelled", error: "cancelled" } : { status: "failed", error: message };
  }

  if (signal.aborted && outcome.status === "succeeded") {
    // A cancel that landed after the last step already completed: the work happened, keep the truth.
    logEntry(runId, "warn", "cancel requested after the run had already completed; result kept");
  } else if (signal.aborted && outcome.status !== "cancelled") {
    outcome = { ...outcome, status: "cancelled", error: outcome.error ?? "cancelled" };
  }
  logEntry(runId, outcome.status === "failed" ? "error" : "info", `run ${outcome.status}${outcome.error ? `: ${outcome.error}` : ""}`);
  const finished = mk2.finishProtocolRun(runId, outcome) ?? mk2.getProtocolRun(runId);
  if (!finished) {
    // The protocol (and its runs) was deleted while this run was still finishing; nothing left to publish.
    hostLog(SCOPE, "warn", `run ${runId} finished after its protocol was deleted`, { protocolId: protocol.id, status: outcome.status });
    return { ...run, status: outcome.status, finishedAt: Date.now(), outputText: outcome.outputText ?? null, error: outcome.error ?? null };
  }
  run = finished;
  publishRun(run);
  emitFinished(protocol, run, opts.event);
  // Run report (roadmap 6c): read the current flag so a toggle during the run is honoured.
  const wantsReport = (mk2.getProtocol(protocol.id)?.report ?? protocol.report) && run.status !== "cancelled";
  if (wantsReport) {
    try {
      const withReport = await finishReport(protocol, run);
      if (withReport) {
        run = withReport;
        publishRun(run);
      }
    } catch (e) {
      hostLog(SCOPE, "warn", "run report failed", { error: e, runId });
    }
  }
  return run;
}

async function executeToolchain(
  protocol: Protocol,
  runId: string,
  actor: Actor,
  event: unknown,
  signal: AbortSignal,
): Promise<{ status: "succeeded" | "failed" | "cancelled"; outputText?: string | null; error?: string | null }> {
  const def = protocol.definition;
  if (def.kind !== "toolchain") return { status: "failed", error: "definition is not a toolchain" };
  const steps = def.steps ?? [];
  if (!steps.length) return { status: "failed", error: "toolchain has no steps" };

  const outputs: Record<string, StepOutput> = {};
  const executeTool = getExecutor();
  let lastOutput = "";
  let failures = 0;
  const undoPlan: ProtocolUndoStep[] = []; // newest first

  for (const step of steps) {
    if (signal.aborted) return { status: "cancelled", outputText: lastOutput || null, error: "cancelled" };
    const scope = buildScope(outputs, event, new Date(), protocol);
    const onError = (step as { onError?: "stop" | "continue" }).onError ?? "stop";
    const startedAt = Date.now();
    let out: StepOutput;

    if (isAgentStep(step)) {
      logEntry(runId, "info", `agent step: ${step.agent.goal.slice(0, 200)}`, { step: step.id });
      out = await runAgentStep(protocol, step.id, step.agent.goal, step.agent.maxIterations ?? 10, outputs, event, actor, signal);
    } else {
      const input = resolveStepInput(step.input, scope);
      logEntry(runId, "info", `→ ${step.tool}`, { step: step.id, data: { input: snapshot(input) } });
      let result: ToolResult & { approvalId?: string };
      try {
        result = await executeTool(step.tool, input, actor, "protocol", { signal });
      } catch (e) {
        const message = (e as Error)?.message ?? String(e);
        result = { content: [{ type: "text", text: `Tool "${step.tool}" threw: ${message}` }], isError: true, summary: message };
      }
      const flat = flattenToolResult(result);
      out = { output: flat.text, json: flat.json, isError: !!result.isError, summary: result.summary };
      if (result.approvalId) logEntry(runId, "info", `approval ${result.approvalId} was required`, { step: step.id });
    }

    outputs[step.id] = out;
    const durationMs = Date.now() - startedAt;
    if (out.isError) {
      failures++;
      const message = out.summary || out.output.slice(0, 300) || "step failed";
      logEntry(runId, onError === "continue" ? "warn" : "error", `step "${step.id}" failed (${durationMs} ms): ${message}`, { step: step.id });
      if (signal.aborted) return { status: "cancelled", outputText: lastOutput || null, error: "cancelled" };
      if (onError !== "continue") return { status: "failed", outputText: lastOutput || null, error: `step "${step.id}" failed: ${message}` };
      continue;
    }
    if (out.output) lastOutput = out.output;
    logEntry(runId, "info", `step "${step.id}" ok (${durationMs} ms)${out.summary ? `: ${out.summary}` : ""}`, {
      step: step.id,
      data: { output: out.output.slice(0, 2_000) },
    });
    // Record the compensating call now (not at rollback time) so the plan survives a crash.
    const undo = !isAgentStep(step) ? step.undo : undefined;
    if (undo) {
      const undoInput = resolveStepInput(undo.input, { ...buildScope(outputs, event, new Date(), protocol), output: out.output, json: out.json });
      undoPlan.unshift({ step: step.id, tool: undo.tool, input: undoInput, at: Date.now() });
      try {
        mk2.setProtocolRunUndoPlan(runId, undoPlan);
      } catch (e) {
        hostLog(SCOPE, "warn", "could not persist undo plan", { error: e, runId });
      }
      logEntry(runId, "debug", `undo recorded: ${undo.tool}`, { step: step.id, data: { input: snapshot(undoInput) } });
    }
  }
  const outputText = lastOutput.length > OUTPUT_CAP ? lastOutput.slice(0, OUTPUT_CAP) : lastOutput;
  return { status: "succeeded", outputText: outputText || null, error: failures ? `${failures} step(s) failed and were skipped` : null };
}

/** Conversation the protocol's agent steps share; created on first use and pinned in definition.meta. */
function ensureProtocolConversation(protocol: Protocol): string {
  const def = protocol.definition;
  const meta = (def.meta ?? {}) as Record<string, unknown>;
  const existingId = typeof meta.conversationId === "string" && meta.conversationId ? meta.conversationId : null;
  const id = existingId ?? `protocol:${protocol.id}`;
  try {
    if (!mk2.getConversation(id)) mk2.createConversation({ id, title: `Protocol: ${protocol.name}`.slice(0, 200), channelOrigin: "protocol" });
  } catch (e) {
    hostLog(SCOPE, "warn", "could not create protocol conversation", { error: e });
  }
  if (!existingId) {
    try {
      // Read-modify-write the *current* row: the snapshot taken at startRun may be stale if the
      // protocol was edited while this run was in progress, and must not clobber those edits.
      const current = mk2.getProtocol(protocol.id);
      if (current) {
        const curMeta = (current.definition.meta ?? {}) as Record<string, unknown>;
        if (typeof curMeta.conversationId !== "string" || !curMeta.conversationId) {
          mk2.updateProtocol(protocol.id, { definition: { ...current.definition, meta: { ...curMeta, conversationId: id } } as Protocol["definition"] });
        }
      }
      (def as { meta?: Record<string, unknown> }).meta = { ...meta, conversationId: id };
    } catch (e) {
      hostLog(SCOPE, "warn", "could not persist protocol conversation id", { error: e });
    }
  }
  return id;
}

async function runAgentStep(
  protocol: Protocol,
  stepId: string,
  goal: string,
  maxIterations: number,
  outputs: Record<string, StepOutput>,
  event: unknown,
  actor: Actor,
  signal: AbortSignal,
): Promise<StepOutput> {
  const conversationId = ensureProtocolConversation(protocol);
  const parts = [`Protocol "${protocol.name}" — step "${stepId}".`, `Goal: ${goal}`];
  const prior = Object.entries(outputs);
  if (prior.length) {
    parts.push("Outputs of earlier steps:");
    for (const [id, o] of prior) {
      const text = o.output.length > STEP_CONTEXT_CAP ? `${o.output.slice(0, STEP_CONTEXT_CAP)}…` : o.output;
      parts.push(`[${id}]${o.isError ? " (failed)" : ""}: ${text || "(empty)"}`);
    }
  }
  if (event !== undefined) parts.push(`Triggering event: ${String(snapshot(event, 4_000) !== null ? JSON.stringify(snapshot(event, 4_000)) : "")}`);
  parts.push("Complete the goal using your tools, then reply with the result as plain text (it becomes this step's output).");
  try {
    const r = await getAgentTurn()({
      conversationId,
      input: { text: parts.join("\n\n") },
      channel: "protocol",
      actor,
      maxIterations: Math.min(10, Math.max(1, maxIterations)),
      signal,
    });
    const ok = r.status === "succeeded";
    return { output: r.text ?? "", isError: !ok, summary: ok ? undefined : r.error ?? `agent turn ${r.status}` };
  } catch (e) {
    const message = (e as Error)?.message ?? String(e);
    return { output: "", isError: true, summary: `agent step failed: ${message}` };
  }
}

async function executeScript(
  protocol: Protocol,
  runId: string,
  event: unknown,
  signal: AbortSignal,
): Promise<{ status: "succeeded" | "failed" | "cancelled"; outputText?: string | null; error?: string | null }> {
  const def = protocol.definition;
  if (def.kind !== "script") return { status: "failed", error: "definition is not a script" };
  const timeoutMs = def.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS;
  const { dir, file } = prepareScriptDir(protocol.id, def.source);
  logEntry(runId, "info", `script written to ${file}; timeout ${Math.round(timeoutMs / 1000)} s`);
  const env = scriptEnv({ runId, protocolId: protocol.id, event, ttlMs: timeoutMs + 60_000 });
  const res = await runScript({ dir, env, timeoutMs, signal });
  if (res.stdout) logEntry(runId, "info", "stdout", { data: res.stdout });
  if (res.stderr) logEntry(runId, res.exitCode === 0 ? "warn" : "error", "stderr", { data: res.stderr });
  logEntry(runId, "info", `process exited with code ${res.exitCode ?? "null"} after ${res.durationMs} ms`);
  const outputText = res.stdout ? res.stdout.slice(0, OUTPUT_CAP) : null;
  if (res.cancelled || signal.aborted) return { status: "cancelled", outputText, error: "cancelled" };
  if (res.timedOut) return { status: "failed", outputText, error: `timed out after ${Math.round(timeoutMs / 1000)} s` };
  if (res.exitCode !== 0) {
    const tail = res.stderr.trim().split("\n").slice(-5).join("\n").slice(0, 600);
    return { status: "failed", outputText, error: `exit code ${res.exitCode}${tail ? `: ${tail}` : ""}` };
  }
  return { status: "succeeded", outputText, error: null };
}

// ---------------------------------------------------------------------------
// dry run (no execution)
// ---------------------------------------------------------------------------

function toolMeta(name: string): { risk?: string; policy?: string } {
  try {
    const getRegistry = (agentMod as AnyModule).getToolRegistry as (() => { get?: (n: string) => unknown } | null) | undefined;
    const toolRow = (agentMod as AnyModule).toolRow as ((reg: unknown, t: unknown) => { risk?: string; effectivePolicy?: string; policy?: string }) | undefined;
    const reg = typeof getRegistry === "function" ? getRegistry() : null;
    const tool = reg && typeof reg.get === "function" ? reg.get(name) : null;
    if (!tool) return { policy: "unknown tool" };
    if (typeof toolRow === "function") {
      const row = toolRow(reg, tool);
      return { risk: row.risk, policy: row.effectivePolicy ?? row.policy };
    }
    return { risk: (tool as { risk?: string }).risk };
  } catch {
    return {};
  }
}

/** Resolve the step plan against a sample event without executing anything. */
export function dryRun(protocolOrId: Protocol | string, event?: unknown, now: Date = new Date()): ProtocolDryRun {
  const protocol = loadProtocol(protocolOrId);
  const def = protocol.definition;
  if (def.kind === "script") {
    return { protocolId: protocol.id, steps: [], script: def.source, timeoutMs: def.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS };
  }
  const outputs: Record<string, StepOutput> = {};
  const steps: ProtocolDryRun["steps"] = [];
  for (const step of def.steps ?? []) {
    const scope = buildScope(outputs, event, now, protocol);
    if (isAgentStep(step)) {
      steps.push({ id: step.id, agentGoal: step.agent.goal, resolvedInput: { goal: step.agent.goal, maxIterations: step.agent.maxIterations ?? 10 }, onError: step.onError ?? "stop" });
      outputs[step.id] = { output: `{{steps.${step.id}.output}}` };
      continue;
    }
    const resolvedInput = resolveStepInput(step.input, scope);
    const undo = step.undo ? { tool: step.undo.tool, input: resolveStepInput(step.undo.input, { ...scope, output: `{{steps.${step.id}.output}}` }) } : undefined;
    steps.push({ id: step.id, tool: step.tool, resolvedInput, ...toolMeta(step.tool), onError: step.onError ?? "stop", ...(undo ? { undo } : {}) });
    // Placeholder so later steps show where the dependency is, not an empty string.
    outputs[step.id] = { output: `{{steps.${step.id}.output}}` };
  }
  return { protocolId: protocol.id, steps };
}

// ---------------------------------------------------------------------------
// rollback (roadmap 6b): execute the recorded undo plan, newest step first
// ---------------------------------------------------------------------------

const rollingBack = new Set<string>();

/**
 * Execute the run's undo plan through the policy-applying executor (gated
 * tools still ask). Entries already marked done are skipped; results are
 * written back to the plan and the run log. Throws ProtocolNotFoundError /
 * ProtocolStateError.
 */
export async function rollbackRun(runId: string, opts: { actor?: Actor } = {}): Promise<ProtocolRollbackResult> {
  const run = mk2.getProtocolRun(runId);
  if (!run) throw new ProtocolNotFoundError(runId);
  if (run.status === "running" || run.status === "queued") throw new ProtocolStateError(run.protocolId, `run ${runId} is still ${run.status}; cancel it first`);
  const plan = run.undoPlan ?? [];
  if (!plan.length) throw new ProtocolStateError(run.protocolId, `run ${runId} recorded no undo steps`);
  if (plan.every((u) => u.done)) throw new ProtocolStateError(run.protocolId, `run ${runId} was already rolled back`);
  if (rollingBack.has(runId)) throw new ProtocolBusyError(run.protocolId, runId);
  rollingBack.add(runId);
  const actor: Actor = opts.actor ?? { kind: "protocol", protocolId: run.protocolId, runId };
  const executeTool = getExecutor();
  let executed = 0;
  let failed = 0;
  try {
    logEntry(runId, "info", `rollback started (${plan.filter((u) => !u.done).length} undo step(s))`);
    for (const u of plan) {
      if (u.done) continue;
      logEntry(runId, "info", `↶ ${u.tool}`, { step: u.step, data: { input: snapshot(u.input) } });
      let result: ToolResult & { approvalId?: string };
      try {
        result = await executeTool(u.tool, u.input, actor, "protocol");
      } catch (e) {
        const message = (e as Error)?.message ?? String(e);
        result = { content: [{ type: "text", text: message }], isError: true, summary: message };
      }
      const flat = flattenToolResult(result);
      u.done = true;
      u.ok = !result.isError;
      u.summary = (result.summary ?? flat.text).slice(0, 300);
      u.at = Date.now();
      executed++;
      if (result.isError) failed++;
      logEntry(runId, result.isError ? "error" : "info", `undo "${u.step}" ${result.isError ? "failed" : "ok"}: ${u.summary}`, { step: u.step });
      mk2.setProtocolRunUndoPlan(runId, plan);
    }
    logEntry(runId, failed ? "warn" : "info", `rollback finished: ${executed - failed} ok, ${failed} failed`);
  } finally {
    rollingBack.delete(runId);
  }
  publishRun(mk2.getProtocolRun(runId));
  return { runId, executed, failed, steps: plan };
}
