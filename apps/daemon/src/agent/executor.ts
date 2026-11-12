// THE tool executor (MK2-SPEC §2, §4): policy → approval → run → audit, for
// calls that originate outside a model turn (REST `/api/tools/call`, protocol
// scripts, pulse, nested `ctx.callTool`). It reuses @jarvis/core's ToolRunner
// so the behaviour is identical to the agent loop's.
//
// Dependencies are injected so tests can run it against a tiny inline registry
// with no daemon state.
import {
  ToolRunner,
  ToolRegistry,
  resolveDecision,
  isPolicyDecision,
  shortId,
  type Actor,
  type ApprovalBroker,
  type PolicyDecision,
  type Tool,
  type ToolCallRecord,
  type ToolContext,
  type ToolResult,
  type TurnEvent,
} from "@jarvis/core";

export type ExecuteToolResult = ToolResult & { approvalId?: string; decision?: ToolCallRecord["decision"] };

export interface ExecutorDeps {
  /** The live registry (may be absent before the connectors module has booted). */
  registry: () => ToolRegistry | null | undefined;
  approvals: ApprovalBroker;
  /** Per-tool override from settings `policy.<name>` (undefined = none). */
  getOverride: (toolName: string) => PolicyDecision | undefined;
  /** Settings `shell.allow`. */
  getShellAllowlist: () => readonly string[];
  /** Connector trust (MCP servers default untrusted). */
  isConnectorTrusted: (connectorId: string | undefined, tool: Tool) => boolean;
  /** Settings `approvals.timeoutMin` in ms. */
  approvalTimeoutMs: () => number;
  /** Host services for tools (secrets/settings/emit/log/dataDir). */
  makeContext: (actor: Actor, channel: string | undefined, signal: AbortSignal | undefined) => ToolContext;
  /** Audit sink: persist + bus. */
  audit?: (record: ToolCallRecord) => void | Promise<void>;
  /** Live events (approval_required/resolved, tool_result) for actors with a stream. */
  onEvent?: (event: TurnEvent, actor: Actor) => void;
  toolTimeoutMs?: number;
  now?: () => number;
}

export interface ExecuteToolOptions {
  signal?: AbortSignal;
}

/**
 * Tools that apply their own "send" policy after resolving what they act on
 * (text_contact files ONE approval naming the resolved recipient). For these an
 * `ask` override must not also prompt in the executor / agent loop, or the owner
 * approves twice; `deny` still blocks them here.
 */
export const SELF_GATED_TOOLS: ReadonlySet<string> = new Set(["text_contact"]);

/** The override the executor / turn loop should apply (ask → auto for self-gated tools). */
export function gatedOverride(toolName: string, override: PolicyDecision | undefined): PolicyDecision | undefined {
  return override === "ask" && SELF_GATED_TOOLS.has(toolName) ? "auto" : override;
}

/** Record view that `policy.ts` can index by tool name, reading settings lazily. */
export function overridesView(getOverride: (name: string) => PolicyDecision | undefined): Record<string, PolicyDecision | undefined> {
  return new Proxy({} as Record<string, PolicyDecision | undefined>, {
    get(_t, key) {
      if (typeof key !== "string") return undefined;
      const v = getOverride(key);
      return isPolicyDecision(v) ? v : undefined;
    },
    has(_t, key) {
      return typeof key === "string" && isPolicyDecision(getOverride(key));
    },
  });
}

export type ExecuteToolFn = (
  name: string,
  input: unknown,
  actor: Actor,
  channel?: string,
  opts?: ExecuteToolOptions,
) => Promise<ExecuteToolResult>;

export function createExecutor(deps: ExecutorDeps): ExecuteToolFn {
  const now = deps.now ?? (() => Date.now());

  return async function executeTool(name, input, actor, channel, opts = {}) {
    const registry = safe(() => deps.registry()) ?? null;
    if (!registry) {
      return notReady(`Tool "${name}" cannot run yet: the tool registry has not started.`);
    }
    const records: ToolCallRecord[] = [];
    const hostCtx = deps.makeContext(actor, channel, opts.signal);
    const runner = new ToolRunner({
      registry,
      policy: {
        overrides: overridesView(deps.getOverride),
        shellAllowlist: safe(() => deps.getShellAllowlist()) ?? [],
        isConnectorTrusted: (connectorId, tool) => {
          try {
            return deps.isConnectorTrusted(connectorId, tool);
          } catch {
            return true;
          }
        },
        approvalTimeoutMs: safe(() => deps.approvalTimeoutMs()) ?? undefined,
      },
      approvals: deps.approvals,
      actor,
      channel: channel ?? "web",
      hostCtx,
      emit: (e) => {
        try {
          deps.onEvent?.(e, actor);
        } catch {
          /* listeners never break execution */
        }
      },
      audit: deps.audit,
      onRecord: (r) => records.push(r),
      signal: opts.signal,
      now,
      toolTimeoutMs: deps.toolTimeoutMs ?? 5 * 60 * 1000,
      maxToolResultChars: 30_000,
    });

    const { result } = await runner.execute({ id: `call_${shortId(10)}`, name, input: input ?? {} });
    // The outer call's record is appended last (nested callTool records come first).
    const record = [...records].reverse().find((r) => r.toolName === name) ?? records[records.length - 1];
    const out: ExecuteToolResult = { ...result };
    if (record?.approvalId) out.approvalId = record.approvalId;
    if (record?.decision) out.decision = record.decision;
    return out;
  };
}

/** Policy as the UI shows it: configured (override or default) + effective (with trust, input-less). */
export function describePolicy(
  tool: Tool,
  deps: Pick<ExecutorDeps, "getOverride" | "getShellAllowlist" | "isConnectorTrusted">,
): { override: PolicyDecision | null; policy: PolicyDecision; effectivePolicy: PolicyDecision } {
  const o = deps.getOverride(tool.name);
  const override = isPolicyDecision(o) ? o : null;
  const policy = override ?? resolveDecision({ tool, overrides: null, shellAllowlist: null });
  const effectivePolicy = resolveDecision({
    tool,
    overrides: override ? { [tool.name]: override } : null,
    connectorTrusted: safe(() => deps.isConnectorTrusted(tool.connectorId, tool)) ?? true,
    shellAllowlist: safe(() => deps.getShellAllowlist()) ?? [],
  });
  return { override, policy, effectivePolicy };
}

function notReady(message: string): ExecuteToolResult {
  return { content: [{ type: "text", text: message }], isError: true, summary: message, decision: "deny" };
}

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}
