import type { ReactNode } from "react";
import { cn } from "./cn";

export type TagTone = "default" | "muted" | "strong" | "signal" | "fail" | "ok";

const TONE: Record<TagTone, string> = {
  default: "bg-bg-1 text-fg-2",
  muted: "bg-bg-1 text-fg-3",
  strong: "bg-bg-2 text-fg",
  // working / waiting on you
  signal: "bg-signal/15 text-signal",
  fail: "bg-danger/15 text-danger",
  ok: "bg-ok/12 text-ok",
};
const BARE: Record<TagTone, string> = {
  default: "text-fg-2",
  muted: "text-fg-3",
  strong: "text-fg",
  signal: "text-signal",
  fail: "text-danger",
  ok: "text-ok",
};

/** Text written in capitals for the old bracketed labels reads as a sentence now:
 *  "WAITING FOR APPROVAL" → "Waiting for approval". Short acronyms (API, OK) are left. */
function humanize(node: ReactNode): ReactNode {
  if (typeof node !== "string") return node;
  if (node.length <= 3 || /[a-z]/.test(node) || !/[A-Z]/.test(node)) return node;
  return node.charAt(0) + node.slice(1).toLowerCase();
}

/** Small status chip. `bare` drops the fill (for dense table cells). */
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
  /** Pulsing dot for in-progress states (static under reduced motion). */
  live?: boolean;
  title?: string;
  className?: string;
  bare?: boolean;
}) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex max-w-full items-center gap-1.5 whitespace-nowrap text-[11px] font-medium leading-none",
        bare ? BARE[tone] : cn("h-[22px] rounded-full px-2", TONE[tone]),
        className,
      )}
    >
      {live && <span aria-hidden className="pulse-dot inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-current" />}
      <span className="min-w-0 truncate first-letter:uppercase">{humanize(children)}</span>
    </span>
  );
}
