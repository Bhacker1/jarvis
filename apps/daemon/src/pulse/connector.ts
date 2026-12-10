// The `pulse` meta connector (spec §10): the tools a pulse turn uses to decide
// (notify / stay_quiet / schedule_followup) plus feed access for any actor.
import type { Connector, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { z } from "zod/v4";
import * as mk2 from "../db/repo-mk2";
import { hub } from "../server/ws";
import {
  deliverNotification,
  engineStats,
  getQuietStatus,
  isRunning,
  listFollowups,
  pulseIdOf,
  pulseSettings,
  recordNotify,
  recordStayQuiet,
  runHeartbeat,
  scheduleFollowup,
} from "./engine";

const text = (t: string): ToolResult => ({ content: [{ type: "text", text: t }] });
const json = (value: unknown, summary?: string): ToolResult => ({ content: [{ type: "json", value }], summary });
const fail = (t: string): ToolResult => ({ content: [{ type: "text", text: t }], isError: true, summary: t });

const Urgency = z.enum(["low", "normal", "high"]);

const NotifyInput = z.object({
  text: z.string().min(1).max(2000).describe("The notification, one or two plain sentences, outcome first."),
  urgency: Urgency.default("normal").describe('"high" is delivered even during quiet hours; use it only for time-critical matters.'),
  channel: z
    .string()
    .min(1)
    .max(40)
    .optional()
    .describe("Narrow delivery to one channel id (web, macos-notify, push, telegram, …). Default: the user's configured pulse channels."),
});

const StayQuietInput = z.object({
  reason: z.string().min(1).max(500).describe("One line: why nothing here merits interrupting the user."),
});

const FollowupInput = z.object({
  inMinutes: z.number().min(1).max(7 * 24 * 60).describe("Minutes from now (max one week)."),
  note: z.string().min(1).max(1000).describe("What to check or remind about when the follow-up fires."),
});

const ListPulsesInput = z.object({
  limit: z.number().int().min(1).max(100).default(10),
});

const Empty = z.object({});

const notifyTool: Tool<z.infer<typeof NotifyInput>> = {
  name: "notify",
  description:
    "Send the user a proactive notification on their configured channels (web, macOS notification, push, paired chat apps). During quiet hours only urgency \"high\" is delivered; lower urgencies are held in the Pulse feed. With urgency \"high\" the user may also be rung by phone (setting calls.onHighUrgency). Call at most once per pulse.",
  inputSchema: NotifyInput,
  risk: "write",
  async run(ctx: ToolContext, input) {
    const pulseId = pulseIdOf(ctx.actor);
    const res = await deliverNotification({
      text: input.text,
      urgency: input.urgency,
      channel: input.channel,
      source: pulseId ? "pulse" : `${ctx.actor.kind}`,
    });
    recordNotify(pulseId, input.text, res);
    if (!pulseId) {
      // Not inside a pulse turn (main agent / REST): still record the decision in the feed.
      try {
        const pulse = mk2.insertPulse({
          events: [],
          decision: res.suppressed ? "quiet_hours" : res.delivered.length ? "notify" : "error",
          text: input.text,
          channel: res.delivered.length ? res.delivered.join(",") : null,
          model: null,
        });
        hub.global("pulse", pulse);
      } catch (e) {
        ctx.log("warn", "could not record notify in the pulse feed", { error: e });
      }
    }
    if (res.suppressed) {
      return text(`Quiet hours are active, so this ${input.urgency} notification was held in the Pulse feed and not delivered. Use urgency "high" only if it truly cannot wait.`);
    }
    const via = res.call?.placed ? ` (${res.call.backend ?? "call"})` : "";
    if (res.delivered.length === 0) {
      const why = Object.entries(res.failed)
        .map(([k, v]) => `${k}: ${v}`)
        .join("; ");
      if (res.call?.placed) return text(`No text channel accepted the notification${why ? ` (${why})` : ""}, but the user is being called on their phone${via}.`);
      return fail(`Notification reached no channel${why ? ` (${why})` : ""}.`);
    }
    const calling = res.call?.placed ? ` Also calling the user's phone${via}.` : "";
    return { content: [{ type: "text", text: `Delivered to ${res.delivered.join(", ")}.${calling}` }], summary: `notified via ${res.delivered.join(", ")}` };
  },
};

const stayQuietTool: Tool<z.infer<typeof StayQuietInput>> = {
  name: "stay_quiet",
  description: "End this pulse without notifying the user. Give a one-line reason; it is recorded in the Pulse feed.",
  inputSchema: StayQuietInput,
  risk: "read",
  hidden: true,
  async run(ctx: ToolContext, input) {
    recordStayQuiet(pulseIdOf(ctx.actor), input.reason.trim());
    return { content: [{ type: "text", text: `Staying quiet: ${input.reason.trim()}` }], summary: "stay quiet" };
  },
};

const followupTool: Tool<z.infer<typeof FollowupInput>> = {
  name: "schedule_followup",
  description: "Schedule a follow-up: a `pulse.followup` event fires after the given minutes so a later pulse re-examines the matter (e.g. check whether a reply arrived).",
  inputSchema: FollowupInput,
  risk: "write",
  async run(ctx: ToolContext, input) {
    const f = scheduleFollowup(input.inMinutes, input.note, pulseIdOf(ctx.actor));
    return {
      content: [{ type: "text", text: `Follow-up scheduled for ${new Date(f.dueAt).toISOString()}: ${f.note}` }],
      summary: `follow-up in ${Math.round(input.inMinutes)} min`,
    };
  },
};

const listPulsesTool: Tool<z.infer<typeof ListPulsesInput>> = {
  name: "list_pulses",
  description: "Recent pulse decisions (what JARVIS noticed and whether it notified, stayed quiet or acted), newest first.",
  inputSchema: ListPulsesInput,
  risk: "read",
  async run(_ctx: ToolContext, input) {
    const pulses = mk2.listPulses(input.limit).map((p) => ({
      id: p.id,
      at: new Date(p.createdAt).toISOString(),
      decision: p.decision,
      text: p.text,
      channel: p.channel,
      events: p.events.map((e) => ({ type: e.type, title: e.title, urgency: e.urgency })),
    }));
    return json({ pulses, quiet: getQuietStatus().quiet, followups: listFollowups().length }, `${pulses.length} pulses`);
  },
};

const triggerTool: Tool<z.infer<typeof Empty>> = {
  name: "trigger_heartbeat",
  description: "Run a pulse heartbeat now: review pending events immediately instead of waiting for the next interval.",
  inputSchema: Empty,
  risk: "write",
  async run(ctx: ToolContext) {
    if (pulseIdOf(ctx.actor)) return fail("A pulse turn is already running; the heartbeat would wait on itself.");
    if (!isRunning()) return fail("The pulse engine is not running.");
    runHeartbeat("tool").catch((e) => ctx.log("warn", "heartbeat from tool failed", { error: e }));
    return { content: [{ type: "text", text: "Heartbeat queued; the result will appear in the Pulse feed." }], summary: "heartbeat queued" };
  },
};

export const pulseConnector: Connector = {
  id: "pulse",
  name: "Pulse",
  category: "meta",
  icon: "activity",
  description: "JARVIS's proactive engine: decides when something is worth interrupting the user, delivers notifications, respects quiet hours and schedules follow-ups.",
  requirements: [],
  guidance:
    "Pulse tools: `notify` sends the user a proactive message on their configured channels (at most once per pulse; quiet hours hold anything below urgency high). `schedule_followup` re-raises a matter later. `list_pulses` shows recent decisions. `trigger_heartbeat` reviews pending events now. In normal conversation, prefer replying directly over `notify` unless the user is on another device or asked to be pinged.",
  status() {
    const s = engineStats();
    return s.running
      ? { state: "ready", detail: `Engine running; ${s.turnsRun} pulse turn${s.turnsRun === 1 ? "" : "s"} this session` }
      : { state: "error", detail: "Pulse engine not started" };
  },
  tools() {
    return [notifyTool, stayQuietTool, followupTool, listPulsesTool, triggerTool];
  },
  async selfTest() {
    const t0 = Date.now();
    try {
      const s = pulseSettings();
      const n = mk2.listPulses(1).length;
      const q = getQuietStatus();
      return {
        ok: true,
        detail: `Engine ${isRunning() ? "running" : "stopped"}; interval ${s.intervalMin} min; channels ${s.channels.join(", ")}; quiet ${q.quiet ? "active" : "inactive"}; ${n ? "feed has entries" : "feed empty"}`,
        durationMs: Date.now() - t0,
      };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
};
