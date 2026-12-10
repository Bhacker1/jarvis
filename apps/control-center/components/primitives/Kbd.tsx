import type { ReactNode } from "react";
import { cn } from "./cn";

/** Keyboard key hint, drawn as a small keycap: `⌘K`. */
export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        "inline-flex h-5 min-w-5 items-center justify-center rounded-md border border-rule-strong bg-bg-1 px-1 font-sans text-[11px] font-medium leading-none text-fg-2",
        "shadow-[inset_0_1px_0_rgb(255_255_255/0.08),0_1px_0_rgb(0_0_0/0.5)]",
        className,
      )}
    >
      {children}
    </kbd>
  );
}
