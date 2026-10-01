"use client";
// Mark II UI primitives shared by the JARVIS / Pulse / Protocols / Connectors /
// Memory pages. Builds on components/ui.tsx and keeps its visual language.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { X, AlertTriangle, ChevronDown, ChevronRight, Check, Copy } from "lucide-react";
import type { ToolRisk, PolicyDecision, ConnectorState } from "@jarvis/shared";
import { cn, Button, Spinner } from "./ui";

// ---------------------------------------------------------------------------
// Pills
// ---------------------------------------------------------------------------

export function Pill({
  children,
  tone = "zinc",
  className,
  live,
  title,
}: {
  children: ReactNode;
  tone?: "zinc" | "indigo" | "violet" | "emerald" | "amber" | "red" | "blue" | "sky";
  className?: string;
  live?: boolean;
  title?: string;
}) {
  const tones: Record<string, string> = {
    zinc: "bg-zinc-500/15 text-zinc-300",
    indigo: "bg-indigo-500/20 text-indigo-200",
    violet: "bg-violet-500/20 text-violet-200",
    emerald: "bg-emerald-500/20 text-emerald-300",
    amber: "bg-amber-500/20 text-amber-300",
    red: "bg-red-500/20 text-red-300",
    blue: "bg-blue-500/20 text-blue-300",
    sky: "bg-sky-500/20 text-sky-300",
  };
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[11px] font-medium",
        tones[tone],
        className,
      )}
    >
      {live && <span className="pulse-dot h-1.5 w-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

export const RISK_TONE: Record<ToolRisk, "emerald" | "sky" | "amber" | "red" | "violet"> = {
  read: "emerald",
  write: "sky",
  send: "amber",
  destructive: "red",
  shell: "violet",
};
export function RiskBadge({ risk }: { risk: ToolRisk | string }) {
  const tone = RISK_TONE[risk as ToolRisk] ?? "zinc";
  return <Pill tone={tone}>{risk}</Pill>;
}

export function PolicyPill({ policy }: { policy: PolicyDecision | string }) {
  const tone = policy === "auto" ? "emerald" : policy === "deny" ? "red" : "amber";
  return <Pill tone={tone}>{policy}</Pill>;
}

export function StatePill({ state, detail }: { state: ConnectorState | string; detail?: string }) {
  const map: Record<string, { tone: "emerald" | "amber" | "zinc" | "red"; label: string }> = {
    ready: { tone: "emerald", label: "Ready" },
    needs_setup: { tone: "amber", label: "Needs setup" },
    unavailable: { tone: "zinc", label: "Unavailable" },
    error: { tone: "red", label: "Error" },
  };
  const m = map[state] ?? { tone: "zinc", label: state };
  return (
    <Pill tone={m.tone} title={detail}>
      {m.label}
    </Pill>
  );
}

// ---------------------------------------------------------------------------
// Toggle (keyboard accessible switch)
// ---------------------------------------------------------------------------

export function Toggle({
  checked,
  onChange,
  label,
  disabled,
  size = "md",
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label?: string;
  disabled?: boolean;
  size?: "sm" | "md";
}) {
  const w = size === "sm" ? "h-5 w-9" : "h-6 w-11";
  const knob = size === "sm" ? "h-4 w-4" : "h-5 w-5";
  const shift = size === "sm" ? "translate-x-4" : "translate-x-5";
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex shrink-0 items-center rounded-full border border-white/10 transition disabled:opacity-40",
        w,
        checked ? "bg-indigo-500" : "bg-white/10",
      )}
    >
      <span
        className={cn(
          "inline-block rounded-full bg-white shadow transition-transform",
          knob,
          checked ? shift : "translate-x-0.5",
        )}
      />
    </button>
  );
}

// ---------------------------------------------------------------------------
// Drawer (right on desktop, bottom sheet on phone)
// ---------------------------------------------------------------------------

export function Drawer({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  wide,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [open, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            key="backdrop"
            className="fixed inset-0 z-40 bg-black/60 backdrop-blur-[2px]"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            onClick={onClose}
          />
          <motion.aside
            key="panel"
            role="dialog"
            aria-modal="true"
            className={cn(
              "fixed z-50 flex flex-col border-white/10 bg-[#0e131d] shadow-2xl shadow-black/60",
              // phone: bottom sheet
              "inset-x-0 bottom-0 max-h-[92vh] rounded-t-3xl border-t",
              // desktop: right panel
              "md:inset-y-0 md:left-auto md:right-0 md:max-h-none md:rounded-none md:border-l md:border-t-0",
              wide ? "md:w-[720px]" : "md:w-[520px]",
            )}
            initial={{ y: 40, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 40, opacity: 0 }}
            transition={{ type: "spring", stiffness: 380, damping: 34 }}
          >
            <header className="flex items-start justify-between gap-3 border-b border-white/5 px-5 py-4 safe-top">
              <div className="min-w-0">
                <h2 className="truncate text-base font-semibold text-white">{title}</h2>
                {subtitle && <div className="mt-0.5 text-xs text-zinc-400">{subtitle}</div>}
              </div>
              <button
                onClick={onClose}
                aria-label="Close"
                className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-white/5 hover:text-white"
              >
                <X size={16} />
              </button>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
            {footer && <footer className="border-t border-white/5 px-5 py-3 safe-bottom">{footer}</footer>}
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}

// ---------------------------------------------------------------------------
// Feedback blocks
// ---------------------------------------------------------------------------

export function ErrorBox({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) {
  return (
    <div className="flex items-start gap-2 rounded-xl border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-200">
      <AlertTriangle size={14} className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1 break-words">{children}</div>
      {onRetry && (
        <button onClick={onRetry} className="shrink-0 underline underline-offset-2 hover:text-white">
          Retry
        </button>
      )}
    </div>
  );
}

export function Notice({ children, tone = "indigo" }: { children: ReactNode; tone?: "indigo" | "amber" | "emerald" }) {
  const t = {
    indigo: "border-indigo-400/20 bg-indigo-500/10 text-indigo-100",
    amber: "border-amber-400/20 bg-amber-500/10 text-amber-100",
    emerald: "border-emerald-400/20 bg-emerald-500/10 text-emerald-100",
  }[tone];
  return <div className={cn("rounded-xl border px-3 py-2 text-xs", t)}>{children}</div>;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("animate-pulse rounded-xl bg-white/5", className)} />;
}

export function LoadingRows({ n = 3, h = "h-16" }: { n?: number; h?: string }) {
  return (
    <div className="flex flex-col gap-2">
      {Array.from({ length: n }).map((_, i) => (
        <Skeleton key={i} className={h} />
      ))}
    </div>
  );
}

export function SectionTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-3 flex items-center justify-between gap-3">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">{children}</h2>
      {action}
    </div>
  );
}

/** Collapsible region with a chevron. */
export function Expandable({
  summary,
  children,
  defaultOpen,
  className,
}: {
  summary: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(!!defaultOpen);
  return (
    <div className={className}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 text-left text-xs text-zinc-400 hover:text-zinc-200"
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span className="min-w-0 flex-1 truncate">{summary}</span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="overflow-hidden"
          >
            <div className="pt-2">{children}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** Pretty JSON in a scroll box. */
export function JsonView({ value, className, maxHeight = "max-h-64" }: { value: unknown; className?: string; maxHeight?: string }) {
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  return (
    <pre
      className={cn(
        "mono overflow-auto whitespace-pre-wrap break-words rounded-lg border border-white/10 bg-black/40 px-3 py-2 text-[11px] leading-relaxed text-zinc-300",
        maxHeight,
        className,
      )}
    >
      {text}
    </pre>
  );
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      variant="ghost"
      size="sm"
      title={label}
      onClick={() =>
        navigator.clipboard
          ?.writeText(text)
          .then(() => {
            setDone(true);
            setTimeout(() => setDone(false), 1200);
          })
          .catch(() => {})
      }
    >
      {done ? <Check size={13} className="text-emerald-300" /> : <Copy size={13} />}
    </Button>
  );
}

/** Button that shows a spinner while its async handler runs and surfaces errors. */
export function AsyncButton({
  onClick,
  children,
  variant,
  size,
  disabled,
  className,
  title,
  onError,
}: {
  onClick: () => Promise<unknown>;
  children: ReactNode;
  variant?: "primary" | "ghost" | "danger" | "success";
  size?: "sm" | "md" | "lg";
  disabled?: boolean;
  className?: string;
  title?: string;
  onError?: (msg: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  return (
    <Button
      variant={variant}
      size={size}
      className={className}
      title={title}
      disabled={disabled || busy}
      onClick={async () => {
        setBusy(true);
        try {
          await onClick();
        } catch (e) {
          onError?.((e as Error).message);
        } finally {
          if (alive.current) setBusy(false);
        }
      }}
    >
      {busy ? <Spinner className="h-3.5 w-3.5" /> : children}
    </Button>
  );
}

/** Segmented control. */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  size = "md",
  ariaLabel,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: ReactNode }[];
  size?: "sm" | "md";
  ariaLabel?: string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className="inline-flex max-w-full overflow-x-auto rounded-xl border border-white/10 bg-black/20 p-0.5"
    >
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(o.value)}
            className={cn(
              "whitespace-nowrap rounded-lg font-medium transition",
              size === "sm" ? "px-2.5 py-1 text-[11px]" : "px-3 py-1.5 text-xs",
              active ? "bg-white/10 text-white" : "text-zinc-400 hover:text-zinc-200",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Async data hook: loading / error / data with refresh
// ---------------------------------------------------------------------------

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const gen = useRef(0);
  const refresh = useCallback(async (silent = true) => {
    const g = ++gen.current;
    if (!silent) setLoading(true);
    try {
      const d = await fnRef.current();
      if (g === gen.current) {
        setData(d);
        setError(null);
      }
    } catch (e) {
      if (g === gen.current) setError((e as Error).message || "Request failed");
    } finally {
      if (g === gen.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    setLoading(true);
    refresh(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { data, setData, error, loading, refresh };
}

/** Small transient status message (saved ✓ / error). */
export function useFlash(ms = 1800) {
  const [msg, setMsg] = useState<{ text: string; tone: "ok" | "err" } | null>(null);
  const t = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flash = useCallback(
    (text: string, tone: "ok" | "err" = "ok") => {
      setMsg({ text, tone });
      if (t.current) clearTimeout(t.current);
      t.current = setTimeout(() => setMsg(null), tone === "ok" ? ms : ms * 3);
    },
    [ms],
  );
  const node = msg ? (
    <span className={cn("text-xs", msg.tone === "ok" ? "text-emerald-300" : "text-red-300")}>{msg.text}</span>
  ) : null;
  return { flash, node };
}

export function fmtTime(ms?: number | null): string {
  if (!ms) return "";
  const d = new Date(ms);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
export function fmtDateTime(ms?: number | null): string {
  if (!ms) return "";
  const d = new Date(ms);
  return d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
export function fmtMs(ms?: number | null): string {
  if (ms == null) return "";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}
