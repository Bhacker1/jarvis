"use client";
import { cn } from "../primitives";
import { fmtElapsed } from "@/lib/format";
import type { AgentPhase } from "@/lib/agent-state";

/** Header readout: `[ACTING:send_email] 0:12`. Signal colour only for
 *  ACTING and WAITING FOR APPROVAL. When waiting it is a button that opens
 *  the command bar on the approvals. */
export function AgentState({
  phase,
  label,
  elapsedMs,
  onOpenApprovals,
}: {
  phase: AgentPhase;
  label: string;
  elapsedMs: number;
  onOpenApprovals?: () => void;
}) {
  const hot = phase === "acting" || phase === "waiting";
  const body = (
    <>
      <span
        aria-hidden
        className={cn(
          "inline-block h-2 w-2 shrink-0",
          hot ? "bg-signal" : phase === "idle" ? "border border-fg-3" : "bg-fg",
          phase === "acting" && "pulse-dot",
        )}
      />
      <span className={cn("min-w-0 truncate", hot ? "text-signal" : phase === "idle" ? "text-fg-3" : "text-fg")} aria-live="polite">
        [{label}]
      </span>
      <span className="shrink-0 text-fg-3" aria-hidden>
        {fmtElapsed(elapsedMs)}
      </span>
    </>
  );
  const cls = "label flex min-w-0 items-center gap-2";
  if (phase === "waiting" && onOpenApprovals) {
    return (
      <button
        type="button"
        onClick={onOpenApprovals}
        title="Review pending approvals"
        className={cn(cls, "h-8 border border-signal px-2 transition-state hover:bg-bg-1")}
      >
        <span className="sr-only">Agent state: </span>
        {body}
      </button>
    );
  }
  return (
    <div className={cn(cls, "h-8")} role="status">
      <span className="sr-only">Agent state: </span>
      {body}
    </div>
  );
}
