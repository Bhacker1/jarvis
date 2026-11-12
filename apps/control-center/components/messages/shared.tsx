"use client";
// Shared bits for the MESSAGES screen: data loading, error/empty rows, tags.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { apiErrorText, isAuthError, type IMessageLogStatus, type IMessagePolicy, type IMessageVoice } from "@/lib/api";
import { fmtCountdown, logStatusInfo, POLICY_LABEL, remainingMs, UNCONFIRMED_HINT, VOICE_LABEL } from "@/lib/imessage";
import { Button, cn, LoadingRows, Tabs, Tag } from "@/components/primitives";

/** Load `fn` whenever `deps` change; keeps the previous data while reloading. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const seq = useRef(0);
  const reload = useCallback(() => {
    const my = ++seq.current;
    setLoading(true);
    return fnRef
      .current()
      .then((d) => {
        if (my !== seq.current) return;
        setData(d);
        setError(null);
      })
      .catch((e) => {
        if (my === seq.current) setError(e);
      })
      .finally(() => {
        if (my === seq.current) setLoading(false);
      });
  }, []);
  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { data, setData, error, loading, reload };
}

/** Current time, ticking every `ms` while `active`. */
export function useNow(active: boolean, ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [active, ms]);
  return now;
}

/** Signal-outlined FAILED row with the server message (auth errors say so). */
export function ErrorRow({ error, what, onRetry }: { error: unknown; what?: string; onRetry?: () => void }) {
  const auth = isAuthError(error);
  return (
    <div role="alert" className="flex min-w-0 items-start gap-3 border-b border-rule px-3 py-2 outline outline-1 -outline-offset-1 outline-signal">
      <Tag tone="fail" className="shrink-0">
        {auth ? "NOT AUTHORISED" : "FAILED"}
      </Tag>
      <p className="min-w-0 flex-1 break-words text-[13px] text-fg">
        {what ? `${what}: ` : ""}
        {apiErrorText(error)}
        {auth && <span className="block text-fg-2">Open the Control Center from the daemon (owner session) and sign in again.</span>}
      </p>
      {onRetry && (
        <Button size="sm" variant="ghost" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

export function EmptyRow({ children, title }: { children?: ReactNode; title: string }) {
  return (
    <div className="border-b border-rule px-3 py-6">
      <p className="label text-fg-3">{title}</p>
      {children && <div className="mt-1 text-[13px] text-fg-2">{children}</div>}
    </div>
  );
}

/** Loading / error / content switch for a pane. */
export function PaneState({
  loading,
  error,
  hasData,
  what,
  onRetry,
  rows = 4,
  children,
}: {
  loading: boolean;
  error: unknown;
  hasData: boolean;
  what: string;
  onRetry?: () => void;
  rows?: number;
  children: ReactNode;
}) {
  if (!hasData && loading) return <LoadingRows n={rows} />;
  return (
    <>
      {error ? <ErrorRow error={error} what={what} onRetry={onRetry} /> : null}
      {hasData ? children : null}
    </>
  );
}

export function PolicyTag({ policy, className }: { policy: IMessagePolicy; className?: string }) {
  return (
    <Tag tone={policy === "auto" ? "strong" : policy === "draft" ? "default" : "muted"} className={className}>
      {POLICY_LABEL[policy]}
    </Tag>
  );
}

export function VoiceTag({ voice, className }: { voice: IMessageVoice; className?: string }) {
  return (
    <Tag tone="muted" className={className}>
      {VOICE_LABEL[voice]}
    </Tag>
  );
}

export function LogStatusTag({ status, direction = "out", reason }: { status: IMessageLogStatus; direction?: "in" | "out"; reason?: string | null }) {
  const s = logStatusInfo(status, direction);
  return (
    <Tag tone={s.tone} title={status === "unconfirmed" ? UNCONFIRMED_HINT : reason ?? undefined}>
      {s.label}
    </Tag>
  );
}

/** `[AUTO-SEND 0:27]`, ticking. */
export function CountdownTag({ dueAt, now }: { dueAt: number; now: number }) {
  const ms = remainingMs(dueAt, now);
  return (
    <Tag tone="signal" live>
      {ms > 0 ? `AUTO-SEND ${fmtCountdown(ms)}` : "SENDING"}
    </Tag>
  );
}

export const POLICY_OPTIONS: { value: IMessagePolicy; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "draft", label: "Draft" },
  { value: "ignore", label: "Ignore" },
];
export const VOICE_OPTIONS: { value: IMessageVoice; label: string }[] = [
  { value: "owner", label: "As me" },
  { value: "jarvis", label: "As Jarvis" },
];

export function PolicySegmented({ value, onChange, label, size = "md" }: { value: IMessagePolicy; onChange: (v: IMessagePolicy) => void; label: string; size?: "sm" | "md" }) {
  return <Tabs variant="segmented" size={size} ariaLabel={label} value={value} onChange={onChange} options={POLICY_OPTIONS} />;
}
export function VoiceSegmented({ value, onChange, label, size = "md" }: { value: IMessageVoice; onChange: (v: IMessageVoice) => void; label: string; size?: "sm" | "md" }) {
  return <Tabs variant="segmented" size={size} ariaLabel={label} value={value} onChange={onChange} options={VOICE_OPTIONS} />;
}

/** Pane title bar: 40px ruled row with a mono label and actions. */
export function PaneHeader({ title, children, className }: { title: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <div className={cn("flex h-10 min-w-0 shrink-0 items-center gap-2 border-b border-rule px-3", className)}>
      <h2 className="label min-w-0 flex-1 truncate text-fg-2">{title}</h2>
      {children}
    </div>
  );
}

/** Inline result line after an action (status or failure). */
export function Flash({ msg }: { msg: { ok: boolean; text: string } | null }) {
  if (!msg) return null;
  return (
    <p
      role={msg.ok ? "status" : "alert"}
      className={cn("mono px-3 py-2 text-[11px] break-words", msg.ok ? "text-fg-2" : "text-fg outline outline-1 -outline-offset-1 outline-signal")}
    >
      {!msg.ok && <span className="text-signal">[FAILED] </span>}
      {msg.text}
    </p>
  );
}
