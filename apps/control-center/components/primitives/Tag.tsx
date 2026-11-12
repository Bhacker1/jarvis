import type { ReactNode } from "react";
import { cn } from "./cn";

export type TagTone = "default" | "muted" | "strong" | "signal" | "fail";

const TONE: Record<TagTone, string> = {
  default: "text-fg-2",
  muted: "text-fg-3",
  strong: "text-fg",
  // ACTING / WAITING — the only hue
  signal: "text-signal",
  // failure: fg text inside a signal outline, no new hue
  fail: "text-fg outline outline-1 outline-signal -outline-offset-1 px-1",
};

/** Bracketed mono status label: `[ACTING]`. Replaces pills and badges. */
export function Tag({
  children,
  tone = "default",
  live,
  title,
  className,
  bare,
}: {
  children: ReactNode;
  tone?: TagTone;
  /** Blinking marker for in-progress states (static under reduced motion). */
  live?: boolean;
  title?: string;
  className?: string;
  /** Omit the brackets (for dense table cells). */
  bare?: boolean;
}) {
  return (
    <span
      title={title}
      className={cn("label inline-flex max-w-full items-center gap-1 whitespace-nowrap", TONE[tone], className)}
    >
      {live && <span aria-hidden className="pulse-dot inline-block h-1.5 w-1.5 shrink-0 bg-current" />}
      {!bare && <span aria-hidden>[</span>}
      <span className="min-w-0 truncate">{children}</span>
      {!bare && <span aria-hidden>]</span>}
    </span>
  );
}
