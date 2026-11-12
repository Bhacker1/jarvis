// The `protocols` meta connector (MK2-SPEC §8, §10): lets JARVIS craft a
// Protocol (propose → debrief → user approves), run it, list/update it and
// read its runs. Writes go through db/repo-mk2; execution via ./runner.
import type { Connector, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { z } from "zod/v4";
import type { Protocol, ProtocolRun } from "@jarvis/shared";
import * as mk2 from "../db/repo-mk2";
import { hostLog } from "../core/host";
import { hub } from "../server/ws";
import { ProtocolValidationError, describeTrigger, parseDefinition, parseTrigger } from "./normalize";
import { ProtocolBusyError, ProtocolNotFoundError, ProtocolStateError, activeRunFor, rollbackRun, startRun, waitForRun } from "./runner";
import { announceDraft } from "./debrief";
import { installCapability, listCapabilities } from "./library";

const SCOPE = "protocols";
/** How long run_protocol waits before handing back a "still running" result. */
const RUN_TOOL_WAIT_MS = 90_000;

const text = (t: string, summary?: string): ToolResult => ({ content: [{ type: "text", text: t }], summary });
const json = (value: unknown, summary?: string): ToolResult => ({ content: [{ type: "json", value }], summary });
const fail = (t: string): ToolResult => ({ content: [{ type: "text", text: t }], isError: true, summary: t.slice(0, 200) });

// ---------------------------------------------------------------------------
// schemas (zod/v4; loose where the model needs latitude, validated by shared)
// ---------------------------------------------------------------------------

const Kind = z.enum(["toolchain", "script"]);
const Policy = z.enum(["ask", "auto"]);
const Status = z.enum(["draft", "active", "paused", "archived"]);

const TriggerInput = z
  .object({
    type: z.enum(["manual", "cron", "event", "interval"]).describe("How the protocol starts."),
    cron: z.string().optional().describe('5-field cron in the user\'s timezone, e.g. "0 8 * * 1-5" (type=cron).'),
    expr: z.string().optional().describe("Wire-shape alias of `cron` (type=cron)."),
    eventType: z.string().optional().describe('Event type to match, exact or prefix like "gmail.*" (type=event).'),
    filter: z.record(z.string(), z.unknown()).optional().describe("Optional {path: value} filter on event.data (type=event)."),
    everyMinutes: z.number().min(1).optional().describe("Period in minutes (type=interval)."),
    everyMs: z.number().min(1000).optional().describe("Wire-shape alias: period in milliseconds (type=interval)."),
  })
  .describe("Trigger. manual = only when asked.");

const ToolchainStepInput = z.object({
  id: z.string().min(1).describe("Short unique step id, e.g. 'fetch'."),
  tool: z.string().optional().describe("Registered tool name (tool step)."),
  input: z.record(z.string(), z.unknown()).optional().describe("Tool input; strings may use {{steps.<id>.output}}, {{event.data.x}}, {{now}}."),
  agent: z.object({ goal: z.string().min(1), maxIterations: z.number().int().min(1).max(10).optional() }).optional().describe("Agent step: a bounded sub-turn pursuing this goal instead of a single tool."),
  onError: z.enum(["stop", "continue"]).optional().describe("stop (default) aborts the run; continue skips to the next step."),
  note: z.string().optional().describe("One line shown on the debrief card."),
  undo: z
    .object({ tool: z.string().min(1), input: z.record(z.string(), z.unknown()).optional() })
    .optional()
    .describe("Compensating tool call recorded after this step succeeds (rollback_protocol_run replays them newest-first). Input may use {{output}} = this step's output, plus the usual scope."),
});

const DefinitionInput = z
  .object({
    kind: Kind.optional().describe("toolchain | script; inferred from the shape when omitted."),
    steps: z.array(ToolchainStepInput).optional().describe("Toolchain steps, in order."),
    code: z.string().optional().describe("Script protocols: TypeScript source run with bun. Import { callTool } from '../_lib/jarvis.ts'."),
    source: z.string().optional().describe("Wire-shape alias of `code` (script)."),
    timeoutSec: z.number().min(1).max(6 * 3600).optional().describe("Script timeout in seconds (default 600)."),
    timeoutMs: z.number().min(1000).max(6 * 3_600_000).optional().describe("Wire-shape alias of `timeoutSec`, in milliseconds (script)."),
    meta: z.record(z.string(), z.unknown()).optional().describe("Bookkeeping carried on the definition (touches, riskSummary …)."),
  })
  .describe("toolchain → {steps}; script → {code, timeoutSec?}. Wire names (kind, source, timeoutMs) are accepted too.");

const ProposeInput = z.object({
  name: z.string().min(1).max(120).describe("Short title, e.g. 'Morning inbox triage'."),
  goal: z.string().min(1).max(2000).describe("What the protocol achieves for the user, one or two sentences."),
  kind: Kind,
  definition: DefinitionInput,
  trigger: TriggerInput,
  policy: Policy.describe("ask = each run's gated tools need approval; auto = run unattended (tools whose policy is 'ask' still ask)."),
  touches: z.array(z.string()).max(30).describe("What it reads or changes: accounts, files, apps, people. Shown on the debrief."),
  risk_summary: z.string().min(1).max(1000).describe("Plain-language risk: what could go wrong and what is reversible."),
  report: z.boolean().optional().describe("Compose and deliver a ≤ 60-word report after every run (default false)."),
});

const InstallInput = z.object({
  id: z.string().min(1).describe("Template id from list_capabilities, e.g. 'daily-brief'."),
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("Template params ({key: value}); omitted keys take the template default."),
});

const RollbackInput = z.object({ runId: z.string().min(1).describe("Run id (from get_protocol_runs).") });

const RunInput = z.object({
  idOrName: z.string().min(1).describe("Protocol id or its exact name (case-insensitive)."),
  event: z.record(z.string(), z.unknown()).optional().describe("Optional sample event for {{event.*}} templates."),
});

const ListInput = z.object({
  status: Status.optional().describe("Filter by status; omit for all non-archived."),
  includeArchived: z.boolean().optional(),
});

const UpdateInput = z.object({
  id: z.string().min(1),
  patch: z
    .object({
      name: z.string().min(1).max(120).optional(),
      goal: z.string().max(2000).optional(),
      definition: DefinitionInput.optional(),
      trigger: TriggerInput.optional(),
      policy: Policy.optional(),
    })
    .describe("Fields to change. Definition/trigger replace the whole object."),
});

const SetStatusInput = z.object({
  id: z.string().min(1),
  status: Status.describe("active (runs on its trigger), paused, archived, or draft."),
});

const RunsInput = z.object({
  id: z.string().min(1).describe("Protocol id."),
  limit: z.number().int().min(1).max(50).optional(),
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function findProtocol(idOrName: string): Protocol | null {
  const direct = mk2.getProtocol(idOrName);
  if (direct) return direct;
  const needle = idOrName.trim().toLowerCase();
  const all = mk2.listProtocols({ limit: 500 });
  return all.find((p) => p.name.toLowerCase() === needle && p.status !== "archived") ?? all.find((p) => p.name.toLowerCase() === needle) ?? null;
}

function summarize(p: Protocol) {
  const def = p.definition;
  const meta = (def.meta ?? {}) as Record<string, unknown>;
  return {
    id: p.id,
    name: p.name,
    goal: p.goal,
    kind: p.kind,
    status: p.status,
    policy: p.policy,
    trigger: describeTrigger(p.trigger),
    steps: def.kind === "toolchain" ? def.steps.map((s) => ("agent" in s && s.agent ? `${s.id}: agent → ${s.agent.goal.slice(0, 80)}` : `${s.id}: ${(s as { tool: string }).tool}`)) : undefined,
    scriptBytes: def.kind === "script" ? def.source.length : undefined,
    touches: Array.isArray(meta.touches) ? meta.touches : undefined,
    riskSummary: typeof meta.riskSummary === "string" ? meta.riskSummary : undefined,
    lastRunAt: p.lastRunAt,
    runCount: p.runCount,
    running: !!activeRunFor(p.id),
  };
}

function runSummary(r: ProtocolRun) {
  return {
    id: r.id,
    protocolId: r.protocolId,
    status: r.status,
    trigger: r.trigger,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    durationMs: r.startedAt && r.finishedAt ? r.finishedAt - r.startedAt : null,
    output: r.outputText ? r.outputText.slice(0, 4_000) : null,
    error: r.error,
    report: r.reportText,
    undoSteps: r.undoPlan?.length ?? 0,
    logTail: r.log.slice(-8).map((l) => `${l.level}${l.step ? ` [${l.step}]` : ""}: ${l.message}`),
  };
}

function debriefText(p: Protocol, touches: string[], risk: string): string {
  const def = p.definition;
  const lines = [
    `Protocol drafted: "${p.name}" (id ${p.id}).`,
    `Goal: ${p.goal}`,
    `Trigger: ${describeTrigger(p.trigger)} · Policy: ${p.policy} · Status: draft`,
  ];
  if (def.kind === "toolchain") {
    lines.push("Steps:");
    def.steps.forEach((s, i) => {
      if ("agent" in s && s.agent) lines.push(`  ${i + 1}. [${s.id}] agent: ${s.agent.goal}`);
      else {
        const ts = s as { id: string; tool: string; onError?: string; note?: string };
        lines.push(`  ${i + 1}. [${ts.id}] ${ts.tool}${ts.onError === "continue" ? " (continue on error)" : ""}${ts.note ? ` — ${ts.note}` : ""}`);
      }
    });
  } else {
    lines.push(`Script: ${def.source.split("\n").length} lines, timeout ${Math.round((def.timeoutMs ?? 600_000) / 1000)} s`);
  }
  if (touches.length) lines.push(`Touches: ${touches.join(", ")}`);
  lines.push(`Risk: ${risk}`);
  return lines.join("\n");
}

function errorResult(e: unknown): ToolResult {
  if (e instanceof ProtocolValidationError) {
    const detail = e.issues.map((i) => `${i.path || "(root)"}: ${i.message}`).join("; ");
    return fail(`${e.message}${detail ? ` — ${detail}` : ""}`);
  }
  if (e instanceof ProtocolNotFoundError || e instanceof ProtocolBusyError || e instanceof ProtocolStateError) return fail(e.message);
  return fail((e as Error)?.message ?? String(e));
}

// ---------------------------------------------------------------------------
// tools
// ---------------------------------------------------------------------------

const proposeTool: Tool<z.infer<typeof ProposeInput>> = {
  name: "propose_protocol",
  description:
    "Craft a Protocol (a reusable, runnable solution) for a multi-step or recurring request and save it as a DRAFT for the user to approve. Use this instead of narrating a plan. A toolchain is an ordered list of tool calls (inputs may reference earlier outputs with {{steps.<id>.output}}, the triggering event with {{event.data.x}}, and {{now}}) or agent sub-steps; a script is TypeScript run by bun that calls tools via `import { callTool } from '../_lib/jarvis.ts'`. Returns the debrief; present it concisely and ask the user to approve & activate, run once, edit, or discard.",
  inputSchema: ProposeInput,
  risk: "write",
  async run(ctx: ToolContext, input) {
    try {
      const definition = parseDefinition(input.definition, input.kind);
      const trigger = parseTrigger(input.trigger);
      const touches = input.touches.map((t) => t.trim()).filter(Boolean);
      const defWithMeta = { ...definition, meta: { ...(definition.meta ?? {}), touches, riskSummary: input.risk_summary } } as typeof definition;
      const protocol = mk2.createProtocol({
        name: input.name,
        goal: input.goal,
        definition: defWithMeta,
        trigger,
        policy: input.policy,
        status: "draft",
        createdBy: "agent",
        report: input.report ?? false,
      });
      const conversationId = ctx.actor.kind === "agent" ? ctx.actor.conversationId : undefined;
      announceDraft(protocol, touches, input.risk_summary, conversationId);
      hostLog(SCOPE, "info", `protocol drafted: "${protocol.name}" (${protocol.id})`);
      const brief = debriefText(protocol, touches, input.risk_summary);
      return text(
        `${brief}\n\nThe UI is showing this as a Debrief card. Present the debrief to the user concisely (outcome first: what it does, when it runs, what it touches, the risk), then ask in one line whether to approve & activate it, run it once now, edit it, or discard it. Do not run it until they say so. To activate: set_protocol_status {id:"${protocol.id}", status:"active"}; to run once: run_protocol {idOrName:"${protocol.id}"}.`,
        `drafted protocol "${protocol.name}"`,
      );
    } catch (e) {
      return errorResult(e);
    }
  },
};

const runTool: Tool<z.infer<typeof RunInput>> = {
  name: "run_protocol",
  description:
    "Run a protocol now (by id or exact name). Draft, active and paused protocols can be run; archived cannot. Waits up to 90 seconds for the result; if the run is still going it returns the run id so you can check get_protocol_runs later. Tools inside the protocol follow the user's normal approval policy.",
  inputSchema: RunInput,
  // Running a protocol executes whatever it contains — for script protocols
  // that is arbitrary code as the daemon user — so it is gated like a shell
  // command (ask by default) rather than treated as a plain write.
  risk: "shell",
  async run(ctx: ToolContext, input) {
    const protocol = findProtocol(input.idOrName);
    if (!protocol) return fail(`No protocol matches "${input.idOrName}". Use list_protocols to see what exists.`);
    try {
      const trigger = ctx.actor.kind === "pulse" ? "pulse" : ctx.actor.kind === "agent" ? "agent" : "manual";
      const { run } = startRun(protocol, { trigger, event: input.event });
      const settled = await waitForRun(run.id, RUN_TOOL_WAIT_MS);
      const latest = settled ?? mk2.getProtocolRun(run.id) ?? run;
      const summary = runSummary(latest);
      if (latest.status === "running" || latest.status === "queued") {
        return json({ ...summary, note: `Still running after ${RUN_TOOL_WAIT_MS / 1000} s; check later with get_protocol_runs.` }, `run ${run.id} still running`);
      }
      const out: ToolResult = json(summary, `run ${latest.status}${latest.error ? `: ${latest.error.slice(0, 120)}` : ""}`);
      if (latest.status === "failed") out.isError = true;
      return out;
    } catch (e) {
      return errorResult(e);
    }
  },
};

const listTool: Tool<z.infer<typeof ListInput>> = {
  name: "list_protocols",
  description: "List the user's protocols with status, trigger, policy, last run and whether one is running right now.",
  inputSchema: ListInput,
  risk: "read",
  async run(_ctx: ToolContext, input) {
    const rows = mk2.listProtocols(input.status ? { status: input.status } : {}).filter((p) => input.includeArchived || input.status === "archived" || p.status !== "archived");
    if (!rows.length) return text("No protocols yet.");
    return json(rows.map(summarize), `${rows.length} protocol(s)`);
  },
};

const updateTool: Tool<z.infer<typeof UpdateInput>> = {
  name: "update_protocol",
  description:
    "Edit a protocol's name, goal, definition, trigger or policy. Definition and trigger replace the whole object. Changing the definition of an active/paused protocol puts it back in draft until the user re-approves it. Use set_protocol_status to activate/pause/archive.",
  inputSchema: UpdateInput,
  risk: "write",
  async run(ctx: ToolContext, input) {
    const existing = mk2.getProtocol(input.id);
    if (!existing) return fail(`protocol ${input.id} not found`);
    try {
      const patch: Parameters<typeof mk2.updateProtocol>[1] = {};
      if (input.patch.name !== undefined) patch.name = input.patch.name;
      if (input.patch.goal !== undefined) patch.goal = input.patch.goal;
      if (input.patch.policy !== undefined) patch.policy = input.patch.policy;
      if (input.patch.trigger !== undefined) patch.trigger = parseTrigger(input.patch.trigger);
      if (input.patch.definition !== undefined) {
        const def = parseDefinition(input.patch.definition, existing.kind);
        const prevMeta = (existing.definition.meta ?? {}) as Record<string, unknown>;
        // Carry over bookkeeping (touches, risk, agent conversation) unless the patch sets its own.
        patch.definition = { ...def, meta: { ...prevMeta, ...(def.meta ?? {}) } } as typeof def;
      }
      if (!Object.keys(patch).length) return fail("patch is empty");
      let updated = mk2.updateProtocol(input.id, patch);
      if (!updated) return fail(`protocol ${input.id} not found`);
      // New code/steps were never approved: an approved protocol must not keep
      // running (or become runnable on its trigger) with a definition the user
      // has not seen. Re-activation goes through set_protocol_status (gated).
      let note = "";
      if (patch.definition && existing.status !== "draft") {
        updated = mk2.setProtocolStatus(input.id, "draft", `tool:update_protocol ${actorLabel(ctx.actor)} (definition changed)`) ?? updated;
        note = " (definition changed → back to draft; ask the user to re-approve before activating)";
        try {
          hub.global("protocol_status", { protocol: updated });
        } catch {
          /* ignore */
        }
      }
      return json({ ...summarize(updated), ...(note ? { note: note.trim() } : {}) }, `updated "${updated.name}"${note}`);
    } catch (e) {
      return errorResult(e);
    }
  },
};

/** Who is acting, for the protocol status log ("agent:main", "pulse:…", "protocol:…", "user:web"). */
export function actorLabel(actor: ToolContext["actor"]): string {
  switch (actor.kind) {
    case "agent":
      return `agent:${actor.conversationId}`;
    case "pulse":
      return `pulse:${actor.pulseId.slice(0, 8)}`;
    case "protocol":
      return `protocol:${actor.protocolId.slice(0, 8)} run:${actor.runId.slice(0, 8)}`;
    case "user":
      return `user:${actor.via}`;
    default:
      return actor.kind;
  }
}

const statusTool: Tool<z.infer<typeof SetStatusInput>> = {
  name: "set_protocol_status",
  description: "Change a protocol's status: active (approve a debrief / resume; it then runs on its trigger), paused, archived, or draft.",
  inputSchema: SetStatusInput,
  // Activating lets the protocol run unattended on its trigger (scripts = code
  // execution), so this is the user's approval step: gated like shell.
  risk: "shell",
  async run(ctx: ToolContext, input) {
    const existing = mk2.getProtocol(input.id);
    if (!existing) return fail(`protocol ${input.id} not found`);
    if (input.status === "active") {
      try {
        parseTrigger(existing.trigger);
        parseDefinition(existing.definition, existing.kind);
      } catch (e) {
        return errorResult(e);
      }
    }
    const updated = mk2.setProtocolStatus(input.id, input.status, `tool:set_protocol_status ${actorLabel(ctx.actor)}`);
    if (!updated) return fail(`protocol ${input.id} not found`);
    hostLog(SCOPE, "info", `protocol "${updated.name}" → ${updated.status}`, { via: actorLabel(ctx.actor) });
    try {
      hub.global("protocol_status", { protocol: updated });
    } catch {
      /* ignore */
    }
    const when = updated.status === "active" && updated.trigger.type !== "manual" ? ` It will run ${describeTrigger(updated.trigger)}.` : "";
    return text(`Protocol "${updated.name}" is now ${updated.status}.${when}`, `${updated.name} → ${updated.status}`);
  },
};

const runsTool: Tool<z.infer<typeof RunsInput>> = {
  name: "get_protocol_runs",
  description: "Recent runs of a protocol (status, trigger, duration, output, error, log tail). Newest first.",
  inputSchema: RunsInput,
  risk: "read",
  async run(_ctx: ToolContext, input) {
    const protocol = mk2.getProtocol(input.id);
    if (!protocol) return fail(`protocol ${input.id} not found`);
    const runs = mk2.listProtocolRuns({ protocolId: input.id, limit: input.limit ?? 10 });
    if (!runs.length) return text(`"${protocol.name}" has not run yet.`);
    return json({ protocol: protocol.name, running: activeRunFor(protocol.id), runs: runs.map(runSummary) }, `${runs.length} run(s)`);
  },
};

const listCapabilitiesTool: Tool<Record<string, never>> = {
  name: "list_capabilities",
  description: "List the built-in capability library: ready-made protocol templates (inbox triage, deal chaser, deploy-and-monitor, weekly review, competitor watch, daily brief) with their params. Install one with install_capability.",
  inputSchema: z.object({}),
  risk: "read",
  async run() {
    const list = listCapabilities().map((t) => ({ id: t.id, name: t.name, goal: t.goal, params: t.params, trigger: describeTrigger(parseTriggerSafe(t.trigger)), policy: t.policy, touches: t.touches, riskSummary: t.riskSummary, report: t.report }));
    return json(list, `${list.length} template(s)`);
  },
};

function parseTriggerSafe(raw: unknown) {
  try {
    return parseTrigger(raw);
  } catch {
    return { type: "manual" as const };
  }
}

const installTool: Tool<z.infer<typeof InstallInput>> = {
  name: "install_capability",
  description: "Install a capability template as a DRAFT protocol (same debrief flow as propose_protocol). Returns the debrief; present it and ask the user to approve & activate, run once, edit or discard. Nothing runs until they say so.",
  inputSchema: InstallInput,
  risk: "write",
  async run(ctx: ToolContext, input) {
    try {
      const conversationId = ctx.actor.kind === "agent" ? ctx.actor.conversationId : undefined;
      const { protocol, touches, riskSummary } = installCapability(input.id, { params: input.params, createdBy: "agent", conversationId });
      const brief = debriefText(protocol, touches, riskSummary);
      return text(
        `${brief}\n\nThe UI is showing this as a Debrief card. Present it concisely and ask in one line whether to approve & activate, run once, edit, or discard. To activate: set_protocol_status {id:"${protocol.id}", status:"active"}; to run once: run_protocol {idOrName:"${protocol.id}"}.`,
        `installed "${protocol.name}" as draft`,
      );
    } catch (e) {
      return errorResult(e);
    }
  },
};

const rollbackTool: Tool<z.infer<typeof RollbackInput>> = {
  name: "rollback_protocol_run",
  description: "Undo a finished protocol run by replaying the compensating calls its toolchain steps declared (`undo`), newest step first. Each undo call follows the user's normal tool approval policy. Fails when the run recorded no undo steps or was already rolled back.",
  inputSchema: RollbackInput,
  // Replays arbitrary tool calls declared by the protocol author → gated like run_protocol.
  risk: "shell",
  async run(_ctx: ToolContext, input) {
    try {
      const res = await rollbackRun(input.runId);
      const out = json(res, `rollback: ${res.executed - res.failed} ok, ${res.failed} failed`);
      if (res.failed) out.isError = true;
      return out;
    } catch (e) {
      return errorResult(e);
    }
  },
};

// ---------------------------------------------------------------------------
// connector
// ---------------------------------------------------------------------------

export const protocolsConnector: Connector = {
  id: "protocols",
  name: "Protocols",
  category: "meta",
  description: "Crafted solutions: propose a protocol (debrief → approval), run it on demand or on a trigger (cron, interval, event), review runs.",
  icon: "workflow",
  requirements: [],
  status() {
    return { state: "ready", detail: `${mk2.listActiveProtocols().length} active` };
  },
  tools() {
    return [proposeTool, runTool, listTool, updateTool, statusTool, runsTool, listCapabilitiesTool, installTool, rollbackTool];
  },
  async selfTest() {
    const t0 = Date.now();
    const n = mk2.listProtocols({ limit: 1 }).length;
    return { ok: true, detail: `protocols table readable (${n >= 0 ? "ok" : "?"})`, durationMs: Date.now() - t0 };
  },
  guidance:
    "Capability library: before drafting a protocol from scratch, check list_capabilities — if a template fits, install_capability with the user's params. Reversible steps: give toolchain steps an `undo` so rollback_protocol_run can revert a run. " +
    "Protocols: when the user asks for something multi-step, recurring, or that should happen automatically, call propose_protocol rather than narrating a plan or doing the steps ad hoc. Prefer a toolchain of existing tools; use an agent step only when judgement is needed mid-way; write a script only when logic/loops are required. Reference earlier outputs with {{steps.<id>.output}} and event fields with {{event.data.<field>}}. Never activate a protocol or run it until the user approves the debrief (they may say 'approve', 'run', or 'discard'). Policy 'auto' does not bypass tool approvals: send/destructive/shell tools still ask unless the user set them to auto.",
};
