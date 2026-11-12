"use client";
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { cn } from "./cn";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

export type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Leading icon (lucide 16 / stroke 1.5). */
  icon?: ReactNode;
  /** Icon-only square button. Requires `aria-label`. */
  iconOnly?: boolean;
  type?: "button" | "submit" | "reset";
};

const VARIANT: Record<ButtonVariant, string> = {
  // the one primary action: signal fill, near-black text
  primary: "border border-signal bg-signal text-on-signal hover:opacity-90",
  secondary: "border border-rule-strong bg-transparent text-fg hover:bg-bg-1 hover:border-fg-3",
  ghost: "border border-transparent bg-transparent text-fg-2 hover:bg-bg-1 hover:text-fg",
  // destructive: no new hue; fg text on a signal outline
  danger: "border border-signal bg-transparent text-fg hover:bg-bg-1",
};
const SIZE: Record<ButtonSize, string> = {
  sm: "h-6 px-2 text-[11px] gap-1",
  md: "h-8 px-3 text-[13px] gap-2",
  lg: "h-10 px-4 text-[15px] gap-2",
};
const ICON_SIZE: Record<ButtonSize, string> = { sm: "h-6 w-6", md: "h-8 w-8", lg: "h-10 w-10" };

/** Square, flat button. Variants: primary (signal) / secondary (outlined) / ghost / danger. */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "md", icon, iconOnly, className, children, type = "button", ...rest },
  ref,
) {
  if (process.env.NODE_ENV !== "production" && iconOnly && !rest["aria-label"] && !rest.title) {
    // eslint-disable-next-line no-console
    console.warn("Button: icon-only buttons need an aria-label");
  }
  return (
    <button
      ref={ref}
      type={type}
      {...rest}
      aria-label={rest["aria-label"] ?? (iconOnly ? rest.title : undefined)}
      className={cn(
        "inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap font-medium leading-none transition-state",
        "disabled:cursor-not-allowed disabled:opacity-40",
        VARIANT[variant],
        iconOnly ? cn(ICON_SIZE[size], "px-0") : SIZE[size],
        className,
      )}
    >
      {icon}
      {children}
    </button>
  );
});
