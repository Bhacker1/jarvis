"use client";
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { cn } from "./cn";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

export type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Leading icon (lucide 16 / stroke 1.75). */
  icon?: ReactNode;
  /** Icon-only button. Requires `aria-label`. */
  iconOnly?: boolean;
  type?: "button" | "submit" | "reset";
};

// Materials live in globals.css (.btn-*): lit from above, they sink a hair when pressed.
const VARIANT: Record<ButtonVariant, string> = {
  primary: "btn-primary", // the one primary action on a screen
  secondary: "btn-secondary",
  ghost: "btn-ghost",
  danger: "btn-danger", // destructive, or stop
};
const SIZE: Record<ButtonSize, string> = {
  sm: "h-7 rounded-lg px-2.5 text-[12px] gap-1.5",
  md: "h-9 rounded-[10px] px-3.5 text-[13px] gap-2",
  lg: "h-11 rounded-xl px-5 text-[15px] gap-2",
};
const ICON_SIZE: Record<ButtonSize, string> = { sm: "h-7 w-7 rounded-lg", md: "h-9 w-9 rounded-[10px]", lg: "h-11 w-11 rounded-xl" };

/** Tactile button. Variants: primary (accent) / secondary (raised glass) / ghost / danger. */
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
        "disabled:cursor-not-allowed disabled:opacity-45",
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
