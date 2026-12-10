"use client";
import type { KeyboardEvent, ReactNode } from "react";
import { cn } from "./cn";

/** A ruled list row (replaces cards): 40px default / 32px dense, hover = bg-1,
 *  selected = 2px signal bar on the left. With `onClick` it becomes keyboard
 *  operable (role=button, Enter/Space) — use `as="li"` inside a <ul>. */
export function Row({
  children,
  selected,
  onClick,
  dense,
  className,
  as = "div",
  ariaLabel,
  fail,
}: {
  children: ReactNode;
  selected?: boolean;
  onClick?: () => void;
  dense?: boolean;
  className?: string;
  as?: "div" | "li";
  ariaLabel?: string;
  /** Failure state: signal outline, fg text. */
  fail?: boolean;
}) {
  const El = as;
  const onKey = onClick
    ? (e: KeyboardEvent) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }
    : undefined;
  return (
    <El
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      aria-label={ariaLabel}
      aria-current={selected ? "true" : undefined}
      onClick={onClick}
      onKeyDown={onKey}
      className={cn(
        "relative flex min-w-0 items-center gap-3 border-b border-rule px-3 transition-state",
        dense ? "min-h-8" : "min-h-10",
        onClick && "cursor-pointer hover:bg-bg-1",
        selected && "bg-bg-1",
        fail && "outline outline-1 -outline-offset-1 outline-danger/60",
        className,
      )}
    >
      {selected && <span aria-hidden className="absolute inset-y-1.5 left-0 w-[3px] rounded-full bg-signal" />}
      {children}
    </El>
  );
}
