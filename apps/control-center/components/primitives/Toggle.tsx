"use client";
import { cn } from "./cn";

/** A physical-feeling switch (role=switch): recessed track, raised knob. `label` is the
 *  accessible name; set `showLabel` to render it, `stateText` to show On/Off beside it. */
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
  const track = size === "sm" ? "h-[18px] w-8" : "h-[22px] w-10";
  const knob = size === "sm" ? "h-3.5 w-3.5" : "h-[18px] w-[18px]";
  const shift = size === "sm" ? "translate-x-[14px]" : "translate-x-[18px]";
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={showLabel ? undefined : label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn("group inline-flex shrink-0 items-center gap-2 disabled:cursor-not-allowed disabled:opacity-45", className)}
    >
      <span
        aria-hidden
        className={cn(
          "relative inline-block shrink-0 rounded-full border transition-state",
          track,
          checked
            ? "border-[rgb(255_205_170/0.45)] bg-[linear-gradient(180deg,var(--signal-lo),var(--signal))] shadow-[inset_0_1px_2px_rgb(120_40_0/0.5)]"
            : "border-rule bg-[rgb(0_0_0/0.35)] shadow-[inset_0_1px_2px_rgb(0_0_0/0.6)] group-hover:border-rule-strong",
        )}
      >
        <span
          className={cn(
            "absolute left-px top-1/2 -translate-y-1/2 rounded-full transition-state",
            "bg-[linear-gradient(180deg,#ffffff,#d5d8de)] shadow-[0_1px_2px_rgb(0_0_0/0.5),inset_0_1px_0_#fff]",
            knob,
            checked ? shift : "translate-x-0 opacity-80",
          )}
        />
      </span>
      {stateText && <span className="label w-6 text-left text-fg-2">{checked ? "On" : "Off"}</span>}
      {showLabel && label && <span className="text-[13px] text-fg">{label}</span>}
    </button>
  );
}
