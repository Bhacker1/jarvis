// What the tool-running agent is told about pending approvals (TurnContext.pendingApprovals).
//
// Some approval effects quote text the owner did not write: an `imessage_reply`
// effect contains a model-drafted reply to a third party's message, which can echo
// that third party's words. Putting it verbatim into an agent turn would be an
// indirect prompt-injection path into the agent that runs tools. Those approvals
// are reduced to a neutral line (code + masked contact). Owner-initiated approvals
// (text_contact, the agent's own tool calls) keep their effect.
import type { Approval } from "@jarvis/core";

/** Approvals whose effect carries model-drafted or third-party text. */
export const UNTRUSTED_EFFECT_TOOLS: ReadonlySet<string> = new Set(["imessage_reply"]);

function maskedTo(a: Pick<Approval, "input">): string {
  const to = (a.input as { to?: unknown } | null)?.to;
  // `to` is already masked by the responder ("•••4567" / "group …ab12"); re-mask defensively.
  if (typeof to !== "string" || !to) return "a contact";
  const s = to.trim();
  if (/^(•|group )/.test(s)) return s.slice(0, 24);
  return s.length <= 4 ? "•••" : `•••${s.slice(-4)}`;
}

/** The effect line the agent may see for one pending approval. */
export function agentSafeEffect(a: Pick<Approval, "toolName" | "effect" | "input">): string {
  if (UNTRUSTED_EFFECT_TOOLS.has(a.toolName)) return `iMessage reply draft to ${maskedTo(a)} awaiting the owner's approval (text withheld; the owner reviews it in Control Center → Messages)`;
  return a.effect;
}

export function agentPendingApprovals(pending: readonly Pick<Approval, "code" | "toolName" | "effect" | "input">[]): { code: string; effect: string }[] {
  return pending.map((a) => ({ code: a.code, effect: agentSafeEffect(a) }));
}
