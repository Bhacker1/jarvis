"use client";
import { cn } from "./cn";

/** Square switch (role=switch). `label` is the accessible name; set `showLabel`
 *  to render it as visible text, `stateText` to show ON/OFF next to it. */
export function Toggle({
  checked,
  onChange,
  label,
  disabled,
  size = "md",
  showLabel,
  stateText,
  className,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label?: string;
  disabled?: boolean;
  size?: "sm" | "md";
  showLabel?: boolean;
  stateText?: boolean;
  className?: string;
}) {
  const track = size === "sm" ? "h-4 w-7" : "h-5 w-9";
  const knob = size === "sm" ? "h-2.5 w-2.5" : "h-3 w-3";
  const shift = size === "sm" ? "left-[14px]" : "left-[20px]";
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={showLabel ? undefined : label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn("group inline-flex shrink-0 items-center gap-2 disabled:cursor-not-allowed disabled:opacity-40", className)}
    >
      <span
        aria-hidden
        className={cn(
          "relative inline-block shrink-0 border transition-state",
          track,
          checked ? "border-fg bg-fg" : "border-rule-strong bg-bg group-hover:border-fg-3",
        )}
      >
        <span
          className={cn(
            "absolute top-1/2 -translate-y-1/2",
            knob,
            checked ? cn(shift, "bg-bg") : "left-[3px] bg-fg-2",
          )}
        />
      </span>
      {stateText && <span className="label w-6 text-left text-fg-2">{checked ? "ON" : "OFF"}</span>}
      {showLabel && label && <span className="text-[13px] text-fg">{label}</span>}
    </button>
  );
}
