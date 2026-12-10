"use client";
// Mark II UI exports shared by the JARVIS / Pulse / Protocols / Connectors /
// Memory pages. Names and props are unchanged; everything renders through the
// brutalist primitives (components/primitives) and tokens (app/globals.css).
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Check, Copy } from "lucide-react";
import type { ToolRisk, PolicyDecision, ConnectorState } from "@jarvis/shared";
import { cn, Button, Spinner } from "./ui";
import {
  Tag,
  type TagTone,
  StateLabel,
  Tabs,
  Toggle as PToggle,
  Drawer as PDrawer,
  JsonView as PJsonView,
  Skeleton as PSkeleton,
  LoadingRows as PLoadingRows,
} from "./primitives";

// Formatting lives in lib/format.ts; re-exported here for existing imports.
export { fmtTime, fmtDateTime, fmtMs } from "@/lib/format";

// ---------------------------------------------------------------------------
// Pills → bracketed mono tags
// ---------------------------------------------------------------------------

type LegacyTone = "zinc" | "indigo" | "violet" | "emerald" | "amber" | "red" | "blue" | "sky";
/** Legacy colour tones collapse onto the monochrome scale; `red` is a failure
 *  (signal outline), `live` marks in-progress work (signal). */
const TONE_MAP: Record<LegacyTone, TagTone> = {
  zinc: "muted",
  indigo: "default",
  violet: "default",
  emerald: "ok",
  amber: "strong",
  red: "fail",
  blue: "default",
  sky: "default",
};

export function Pill({
  children,
  tone = "zinc",
  className,
  live,
  title,
}: {
  children: ReactNode;
  tone?: LegacyTone;
  className?: string;
  live?: boolean;
  title?: string;
}) {
  return (
    <Tag tone={live ? "signal" : TONE_MAP[tone]} live={live} title={title} className={className}>
      {children}
    </Tag>
  );
}

export const RISK_TONE: Record<ToolRisk, "emerald" | "sky" | "amber" | "red" | "violet"> = {
  read: "emerald",
  write: "sky",
  send: "amber",
  destructive: "red",
  shell: "violet",
};
const RISK_TAG: Record<string, TagTone> = { read: "muted", write: "default", send: "strong", destructive: "strong", shell: "strong" };
export function RiskBadge({ risk }: { risk: ToolRisk | string }) {
  return <Tag tone={RISK_TAG[risk] ?? "default"}>{risk}</Tag>;
}

export function PolicyPill({ policy }: { policy: PolicyDecision | string }) {
  const tone: TagTone = policy === "auto" ? "muted" : policy === "deny" || policy === "denied" ? "fail" : "strong";
  return <Tag tone={tone}>{policy}</Tag>;
}

/** Connector state label. Alias of StateLabel. */
export function StatePill({ state, detail }: { state: ConnectorState | string; detail?: string }) {
  return <StateLabel state={state} detail={detail} />;
}

// ---------------------------------------------------------------------------
// Toggle / Drawer — thin aliases of the primitives
// ---------------------------------------------------------------------------

export function Toggle(props: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label?: string;
  disabled?: boolean;
  size?: "sm" | "md";
}) {
  return <PToggle {...props} />;
}

export function Drawer(props: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  return <PDrawer {...props} />;
}

// ---------------------------------------------------------------------------
// Feedback blocks
// ---------------------------------------------------------------------------

/** Failure block: fg text in a signal outline, labelled [FAILED]. */
export function ErrorBox({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex min-w-0 items-start gap-3 rounded-xl border border-danger/35 bg-danger/10 px-3.5 py-2.5 text-[13px] text-fg">
      <span className="label shrink-0 text-danger">Failed</span>
      <div className="min-w-0 flex-1 break-words">{children}</div>
      {onRetry && (
        <button type="button" onClick={onRetry} className="label shrink-0 text-fg underline underline-offset-2 hover:text-signal">
          Retry
        </button>
      )}
    </div>
  );
}

export function Notice({ children, tone = "indigo" }: { children: ReactNode; tone?: "indigo" | "amber" | "emerald" }) {
  return (
    <div
      className={cn(
        "min-w-0 rounded-xl border px-3.5 py-2.5 text-[13px]",
        tone === "amber" ? "border-signal/35 bg-signal/10 text-fg" : "border-rule bg-bg-1 text-fg-2",
      )}
    >
      {children}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <PSkeleton className={className} />;
}

export function LoadingRows({ n = 3, h = "h-16" }: { n?: number; h?: string }) {
  return <PLoadingRows n={n} h={h} />;
}

export function SectionTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-3 flex min-w-0 items-center justify-between gap-3">
      <h2 className="min-w-0 truncate text-[13px] font-semibold text-fg first-letter:uppercase">{children}</h2>
      {action}
    </div>
  );
}

/** Collapsible region with a chevron (no height animation: layout never moves). */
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
  const id = useId();
  return (
    <div className={className}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={id}
        className="flex w-full min-w-0 items-center gap-1.5 text-left text-[13px] text-fg-2 transition-state hover:text-fg"
      >
        {open ? <ChevronDown size={16} strokeWidth={1.5} aria-hidden /> : <ChevronRight size={16} strokeWidth={1.5} aria-hidden />}
        <span className="min-w-0 flex-1 truncate">{summary}</span>
      </button>
      {open && (
        <div id={id} className="pt-2">
          {children}
        </div>
      )}
    </div>
  );
}

/** Pretty JSON in a scroll box. Alias of the JsonView primitive. */
export function JsonView({ value, className, maxHeight = "max-h-64" }: { value: unknown; className?: string; maxHeight?: string }) {
  return <PJsonView value={value} className={className} maxHeight={maxHeight} />;
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      aria-label={done ? "Copied" : label}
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
      className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-rule-strong bg-bg-1 px-2 text-fg-2 transition-state hover:bg-bg-2 hover:text-fg"
    >
      {done ? <Check size={16} strokeWidth={1.5} aria-hidden /> : <Copy size={16} strokeWidth={1.5} aria-hidden />}
      <span className="label">{done ? "Copied" : label}</span>
    </button>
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
  "aria-label": ariaLabel,
}: {
  onClick: () => Promise<unknown>;
  children: ReactNode;
  variant?: "primary" | "ghost" | "danger" | "success";
  size?: "sm" | "md" | "lg";
  disabled?: boolean;
  className?: string;
  title?: string;
  onError?: (msg: string) => void;
  "aria-label"?: string;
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
      aria-label={ariaLabel}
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
      {busy ? <Spinner className="h-3 w-3" /> : children}
    </Button>
  );
}

/** Segmented control. Alias of Tabs variant="segmented". */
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
  return <Tabs variant="segmented" value={value} onChange={onChange} options={options} size={size} ariaLabel={ariaLabel} />;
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
    <span role="status" className={cn("text-[12px]", msg.tone === "ok" ? "text-ok" : "text-danger")}>
      {msg.tone === "err" && "Failed: "}
      {msg.text}
    </span>
  ) : null;
  return { flash, node };
}

