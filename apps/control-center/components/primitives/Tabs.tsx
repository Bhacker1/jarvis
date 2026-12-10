"use client";
import { useRef, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "./cn";

export type TabOption<T extends string> = { value: T; label: ReactNode; count?: number; disabled?: boolean };

/** Pill tabs (role=tablist) or a segmented control with a raised thumb (role=radiogroup).
 *  Arrow keys / Home / End move the selection; only the active item is tabbable. */
export function Tabs<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
  size = "md",
  variant = "tabs",
  className,
  idPrefix,
  panelId,
}: {
  value: T;
  onChange: (v: T) => void;
  options: TabOption<T>[];
  ariaLabel?: string;
  size?: "sm" | "md";
  /** "tabs" = underline bar; "segmented" = ruled boxes, radio semantics. */
  variant?: "tabs" | "segmented";
  className?: string;
  /** When set, tabs get ids `${idPrefix}-tab-${value}`. */
  idPrefix?: string;
  /** Id of the rendered panel for the ACTIVE tab (only that tab gets aria-controls,
   *  so it never points at a panel that is not in the DOM). Use TabPanel. */
  panelId?: string;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const enabled = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);
  const cur = Math.max(0, options.findIndex((o) => o.value === value));
  const radio = variant === "segmented";

  const onKey = (e: KeyboardEvent) => {
    const pos = enabled.indexOf(cur);
    let next: number | undefined;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = enabled[(pos + 1) % enabled.length];
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = enabled[(pos - 1 + enabled.length) % enabled.length];
    else if (e.key === "Home") next = enabled[0];
    else if (e.key === "End") next = enabled[enabled.length - 1];
    if (next === undefined) return;
    e.preventDefault();
    onChange(options[next].value);
    refs.current[next]?.focus();
  };

  return (
    <div
      className={cn(
        // overflow-x scrolls long tab rows; the 3px padding (cancelled by the
        // negative margin) keeps the 2px+1px focus outline inside the clip box.
        "-m-[3px] flex max-w-[calc(100%+6px)] min-w-0 overflow-x-auto p-[3px]",
        radio ? "inline-flex" : "",
        className,
      )}
    >
      <div
        role={radio ? "radiogroup" : "tablist"}
        aria-label={ariaLabel}
        onKeyDown={onKey}
        className={cn("flex min-w-0 shrink-0", radio ? "well gap-0.5 rounded-[11px] p-[3px]" : "w-full gap-1")}>
      {options.map((o, i) => {
        const active = i === cur;
        return (
          <button
            key={o.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role={radio ? "radio" : "tab"}
            aria-checked={radio ? active : undefined}
            aria-selected={radio ? undefined : active}
            id={idPrefix ? `${idPrefix}-tab-${o.value}` : undefined}
            aria-controls={!radio && active && panelId ? panelId : undefined}
            tabIndex={active ? 0 : -1}
            disabled={o.disabled}
            onClick={() => onChange(o.value)}
            className={cn(
              "label relative shrink-0 whitespace-nowrap rounded-lg transition-state first-letter:uppercase disabled:opacity-40",
              size === "sm" ? "h-7 px-2.5" : "h-8 px-3",
              radio
                ? active
                  ? "bg-[rgb(255_255_255/0.14)] text-fg shadow-[inset_0_1px_0_rgb(255_255_255/0.14),0_1px_2px_rgb(0_0_0/0.5)]"
                  : "text-fg-2 hover:text-fg"
                : active
                  ? "bg-bg-2 text-fg shadow-[inset_0_1px_0_rgb(255_255_255/0.08)]"
                  : "text-fg-3 hover:bg-bg-1 hover:text-fg",
            )}
          >
            {o.label}
            {o.count != null && <span className="ml-1.5 num text-fg-3">{o.count}</span>}
          </button>
        );
      })}
      </div>
    </div>
  );
}

/** Panel for the active tab: pass the same id as Tabs `panelId`. */
export function TabPanel({ id, labelledBy, children, className }: { id: string; labelledBy?: string; children: React.ReactNode; className?: string }) {
  return (
    <div id={id} role="tabpanel" aria-labelledby={labelledBy} tabIndex={0} className={className}>
      {children}
    </div>
  );
}
