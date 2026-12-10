"use client";
import { cn } from "../primitives";
import { fmtElapsed } from "@/lib/format";
import type { AgentPhase } from "@/lib/agent-state";

/** What JARVIS is doing, in words: "Ready", "Thinking", "Using send email",
 *  "2 approvals waiting". */
export function agentStateText(phase: AgentPhase, tool: string | null, pending: number): string {
  if (pending > 0) return pending === 1 ? "1 approval waiting" : `${pending} approvals waiting`;
  if (phase === "acting") return tool ? `Using ${tool.replace(/_/g, " ")}` : "Working";
  if (phase === "thinking") return "Thinking";
  if (phase === "listening") return "Listening";
  if (phase === "waiting") return "Waiting for approval";
  return "Ready";
}

/** One-line status readout. Accent only while working or waiting on the owner; when
 *  waiting it is a button that opens the approvals. */
export function AgentState({
  phase,
  label,
  elapsedMs,
  onOpenApprovals,
  className,
}: {
  phase: AgentPhase;
  /** Already humanised text (see agentStateText). */
  label: string;
  elapsedMs: number;
  onOpenApprovals?: () => void;
  className?: string;
}) {
  const hot = phase === "acting" || phase === "waiting";
  const busy = phase !== "idle";
  const body = (
    <>
      <span className={cn("min-w-0 truncate", hot ? "text-signal" : busy ? "text-fg" : "text-fg-3")} aria-live="polite">
        {label}
      </span>
      {busy && phase !== "waiting" && (
        <span className="num shrink-0 text-fg-3" aria-hidden>
          {fmtElapsed(elapsedMs)}
        </span>
      )}
    </>
  );
  const cls = cn("flex min-w-0 items-center gap-1.5 text-[12px] leading-none", className);
  if (phase === "waiting" && onOpenApprovals) {
    return (
      <button type="button" onClick={onOpenApprovals} title="Review what is waiting for you" className={cn(cls, "underline-offset-2 hover:underline")}>
        <span className="sr-only">JARVIS status: </span>
        {body}
      </button>
    );
  }
  return (
    <div className={cls} role="status">
      <span className="sr-only">JARVIS status: </span>
      {body}
    </div>
  );
}
