"use client";
import { forwardRef, useId, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { cn } from "./cn";
import { Label } from "./Label";

// Controls are recessed wells (globals.css .well): you type *into* them.
export const CONTROL =
  "well w-full min-w-0 rounded-[10px] px-3 text-[13px] text-fg placeholder:text-fg-3 transition-state " +
  "hover:border-rule-strong focus-visible:border-signal/70 disabled:cursor-not-allowed disabled:opacity-45 aria-[invalid=true]:border-danger/70";

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, ...rest },
  ref,
) {
  return <input ref={ref} {...rest} className={cn(CONTROL, "h-9", className)} />;
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea(
  { className, ...rest },
  ref,
) {
  return <textarea ref={ref} {...rest} className={cn(CONTROL, "py-2 leading-[1.45]", className)} />;
});

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select(
  { className, ...rest },
  ref,
) {
  return <select ref={ref} {...rest} className={cn(CONTROL, "select h-9", className)} />;
});

/** Label + control + hint/error. `children` is a render prop receiving the control id
 *  and aria props, or a plain node (then pass `htmlFor` yourself). */
export function Field({
  label,
  hint,
  error,
  htmlFor,
  className,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  htmlFor?: string;
  className?: string;
  children:
    | ReactNode
    | ((p: { id: string; "aria-describedby"?: string; "aria-invalid"?: boolean }) => ReactNode);
}) {
  const auto = useId();
  const id = htmlFor ?? auto;
  const descId = hint || error ? `${id}-desc` : undefined;
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <Label htmlFor={id}>{label}</Label>
      {typeof children === "function"
        ? children({ id, "aria-describedby": descId, "aria-invalid": error ? true : undefined })
        : children}
      {(error || hint) && (
        <p id={descId} className={cn("text-[12px]", error ? "text-danger" : "text-fg-3")}>
          {error ?? hint}
        </p>
      )}
    </div>
  );
}
