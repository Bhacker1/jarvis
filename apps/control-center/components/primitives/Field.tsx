"use client";
import { forwardRef, useId, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { cn } from "./cn";
import { Label } from "./Label";

// 2px radius is the only rounding in the system (inputs only).
export const CONTROL =
  "w-full min-w-0 rounded-[2px] border border-rule-strong bg-bg px-2.5 text-[13px] text-fg placeholder:text-fg-3 transition-state " +
  "hover:border-fg-3 focus-visible:border-signal disabled:cursor-not-allowed disabled:opacity-40 aria-[invalid=true]:border-signal";

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, ...rest },
  ref,
) {
  return <input ref={ref} {...rest} className={cn(CONTROL, "h-8", className)} />;
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea(
  { className, ...rest },
  ref,
) {
  return <textarea ref={ref} {...rest} className={cn(CONTROL, "py-2 leading-[1.35]", className)} />;
});

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select(
  { className, ...rest },
  ref,
) {
  return <select ref={ref} {...rest} className={cn(CONTROL, "h-8 pr-6", className)} />;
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
    <div className={cn("flex min-w-0 flex-col gap-1", className)}>
      <Label htmlFor={id}>{label}</Label>
      {typeof children === "function"
        ? children({ id, "aria-describedby": descId, "aria-invalid": error ? true : undefined })
        : children}
      {(error || hint) && (
        <p id={descId} className={cn("mono text-[11px]", error ? "text-fg" : "text-fg-3")}>
          {error ? <span className="text-signal">FAILED </span> : null}
          {error ?? hint}
        </p>
      )}
    </div>
  );
}
