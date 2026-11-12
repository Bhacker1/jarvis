import type { ReactNode } from "react";
import { cn } from "./cn";

/** Keyboard key hint: `⌘K`. */
export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        "mono inline-flex h-5 min-w-5 items-center justify-center border border-rule-strong px-1 text-[11px] leading-none text-fg-2",
        className,
      )}
    >
      {children}
    </kbd>
  );
}
