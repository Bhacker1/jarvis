"use client";
// Legacy UI exports (names + props unchanged) rendered through the brutalist
// primitives in components/primitives. New code should import primitives directly.
import React, { type ReactNode } from "react";
import type { JobStatus } from "@jarvis/shared";
import {
  cn,
  Button as PButton,
  Input as PInput,
  Textarea as PTextarea,
  Select as PSelect,
  Label as PLabel,
  Tag,
  StateLabel,
  Spinner as PSpinner,
} from "./primitives";

export { cn };

/** A ruled region: 1px rule, square, flat. */
export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("min-w-0 border border-rule bg-bg p-4", className)}>{children}</div>;
}

type BtnProps = {
  children: ReactNode;
  onClick?: () => void;
  variant?: "primary" | "ghost" | "danger" | "success";
  size?: "sm" | "md" | "lg";
  disabled?: boolean;
  type?: "button" | "submit";
  className?: string;
  title?: string;
  "aria-label"?: string;
  "aria-pressed"?: boolean;
  "aria-expanded"?: boolean;
  "aria-controls"?: string;
};
const LEGACY_VARIANT = { primary: "primary", ghost: "ghost", danger: "danger", success: "secondary" } as const;
export function Button({ children, onClick, variant = "primary", size = "md", disabled, type = "button", className, title, "aria-label": ariaLabel, ...aria }: BtnProps) {
  return (
    <PButton
      type={type}
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      {...aria}
      variant={LEGACY_VARIANT[variant]}
      size={size}
      className={className}
    >
      {children}
    </PButton>
  );
}

/** Job status → bracketed state label. Alias of StateLabel. */
export function StatusPill({ status }: { status: JobStatus | string }) {
  return <StateLabel state={status} />;
}

/** Neutral bracketed label. Alias of Tag. */
export function Badge({ children, className }: { children: ReactNode; className?: string }) {
  return <Tag className={className}>{children}</Tag>;
}

export function Spinner({ className }: { className?: string }) {
  return <PSpinner className={className} />;
}

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <PInput {...props} />;
}
export function Textarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <PTextarea {...props} />;
}
export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <PSelect {...props} />;
}
export function Label({ children }: { children: ReactNode }) {
  return (
    <PLabel as="label" className="mb-1">
      {children}
    </PLabel>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="border border-dashed border-rule-strong px-4 py-8 text-center text-[13px] text-fg-3">
      <div className="label mb-1 text-fg-3">[EMPTY]</div>
      {children}
    </div>
  );
}

export function PageTitle({ title, subtitle, action }: { title: string; subtitle?: string; action?: ReactNode }) {
  return (
    <div className="mb-6 flex min-w-0 flex-wrap items-end justify-between gap-4 border-b border-rule pb-4">
      <div className="min-w-0">
        <h1 className="text-[28px] font-semibold leading-[1.2] tracking-tight text-fg">{title}</h1>
        {subtitle && <p className="mt-1 text-[13px] text-fg-2">{subtitle}</p>}
      </div>
      {action && <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div>}
    </div>
  );
}
