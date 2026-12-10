"use client";
import type { Job } from "@jarvis/shared";
import { cn } from "@/components/primitives";
import { jobProgressView } from "@/lib/job-progress";

/** Quiet progress bar + time-remaining line for a Claude Code job. Renders nothing
 *  when the daemon has no estimate (or is too old to send one).
 *  `row` (job list): bar for running/queued, a plain "Done in …" line once finished.
 *  `detail` (job header): the bar in every state it knows, full and static when done. */
export function JobProgress({ job, variant = "row", className }: { job: Job; variant?: "row" | "detail"; className?: string }) {
  const v = jobProgressView(job);
  if (!v) return null;

  const line = v.label ? <div className="mono truncate text-[11px] text-fg-3">{v.label}</div> : null;

  if (variant === "row" && v.tone === "done") return line ? <div className={cn("mt-1 min-w-0", className)}>{line}</div> : null;

  return (
    <div className={cn("min-w-0", variant === "row" ? "mt-2.5" : "mt-4", className)}>
      <div
        role="progressbar"
        aria-label="Job progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={v.pct}
        aria-valuetext={v.label ?? undefined}
        className="progress-track"
      >
        <div className="progress-fill" data-tone={v.tone} data-live={v.live ? "" : undefined} style={{ width: `${v.pct}%` }} />
      </div>
      {line && <div className="mt-1.5">{line}</div>}
    </div>
  );
}
