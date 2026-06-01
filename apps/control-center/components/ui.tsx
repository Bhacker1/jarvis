"use client";
import React, { type ReactNode } from "react";
import type { JobStatus } from "@jarvis/shared";

export function cn(...c: (string | false | null | undefined)[]) {
  return c.filter(Boolean).join(" ");
}

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("glass rounded-2xl p-5 shadow-lg shadow-black/20", className)}>{children}</div>
  );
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
};
export function Button({
  children,
  onClick,
  variant = "primary",
  size = "md",
  disabled,
  type = "button",
  className,
  title,
}: BtnProps) {
  const variants = {
    primary: "bg-indigo-500 hover:bg-indigo-400 text-white shadow shadow-indigo-500/20",
    ghost: "bg-white/5 hover:bg-white/10 text-zinc-200 border border-white/10",
    danger: "bg-red-500/90 hover:bg-red-500 text-white",
    success: "bg-emerald-500 hover:bg-emerald-400 text-white",
  };
  const sizes = { sm: "px-2.5 py-1 text-xs", md: "px-3.5 py-2 text-sm", lg: "px-5 py-2.5 text-base" };
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={cn(
        "rounded-xl font-medium transition active:scale-[.98] disabled:opacity-40 disabled:cursor-not-allowed",
        variants[variant],
        sizes[size],
        className,
      )}
    >
      {children}
    </button>
  );
}

const STATUS: Record<string, { label: string; cls: string }> = {
  queued: { label: "Queued", cls: "bg-zinc-500/20 text-zinc-300" },
  running: { label: "Running", cls: "bg-blue-500/20 text-blue-300" },
  needs_input: { label: "Needs input", cls: "bg-amber-500/20 text-amber-300" },
  succeeded: { label: "Succeeded", cls: "bg-emerald-500/20 text-emerald-300" },
  failed: { label: "Failed", cls: "bg-red-500/20 text-red-300" },
  cancelled: { label: "Cancelled", cls: "bg-zinc-600/30 text-zinc-400" },
};
export function StatusPill({ status }: { status: JobStatus | string }) {
  const s = STATUS[status] ?? STATUS.queued;
  const live = status === "running";
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium", s.cls)}>
      {live && <span className="h-1.5 w-1.5 rounded-full bg-current pulse-dot" />}
      {s.label}
    </span>
  );
}

export function Badge({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex items-center rounded-md bg-white/5 px-2 py-0.5 text-xs text-zinc-300", className)}>
      {children}
    </span>
  );
}

export function Spinner({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-block h-4 w-4 animate-spin rounded-full border-2 border-white/20 border-t-white/80",
        className,
      )}
    />
  );
}

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      className={cn(
        "w-full rounded-xl border border-white/10 bg-black/30 px-3 py-2 text-sm text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-indigo-400/60",
        props.className,
      )}
    />
  );
}
export function Textarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      {...props}
      className={cn(
        "w-full rounded-xl border border-white/10 bg-black/30 px-3 py-2 text-sm text-zinc-100 placeholder-zinc-500 outline-none transition focus:border-indigo-400/60",
        props.className,
      )}
    />
  );
}
export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      {...props}
      className={cn(
        "w-full rounded-xl border border-white/10 bg-black/30 px-3 py-2 text-sm text-zinc-100 outline-none transition focus:border-indigo-400/60",
        props.className,
      )}
    />
  );
}
export function Label({ children }: { children: ReactNode }) {
  return <label className="mb-1 block text-xs font-medium text-zinc-400">{children}</label>;
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-2xl border border-dashed border-white/10 p-8 text-center text-sm text-zinc-500">
      {children}
    </div>
  );
}

export function PageTitle({
  title,
  subtitle,
  action,
}: {
  title: string;
  subtitle?: string;
  action?: ReactNode;
}) {
  return (
    <div className="mb-6 flex items-start justify-between gap-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-white">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-zinc-400">{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}
