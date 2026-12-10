"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PanelRightClose, RefreshCw } from "lucide-react";
import type { ToolCallRecord } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useSocketMessages } from "@/lib/ws";
import { fmtClock, fmtMs } from "@/lib/format";
import { cn, JsonView, useFocusTrap } from "../primitives";

type Status = "RUN" | "WAIT" | "OK" | "FAIL" | "DENY";

export type TraceRow = {
  key: string;
  toolName: string;
  startedAt: number;
  risk?: string;
  policy?: string;
  durationMs?: number;
  status: Status;
  input?: unknown;
  output?: unknown;
  live?: boolean;
};

function fromRecord(r: ToolCallRecord, risk?: string): TraceRow {
  const denied = r.decision === "denied" || r.decision === "deny";
  return {
    key: r.id,
    toolName: r.toolName,
    startedAt: r.startedAt,
    risk,
    policy: r.decision,
    durationMs: r.durationMs,
    status: denied ? "DENY" : r.isError ? "FAIL" : "OK",
    input: r.input,
    output: r.outputSummary,
  };
}

const MATCH_WINDOW_MS = 3000;
const MAX_ROWS = 300;

/** Tool-call rows: /api/tools/calls (polled every 15s while `active`) merged
 *  with live agent-channel WS events, oldest first, capped at MAX_ROWS. */
export function useTraceRows(active: boolean, limit = 100) {
  const [records, setRecords] = useState<ToolCallRecord[]>([]);
  const [live, setLive] = useState<Record<string, TraceRow>>({});
  const [risk, setRisk] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(() => {
    api
      .toolCalls({ limit })
      .then((r) => {
        setRecords(r);
        setError(null);
      })
      .catch((e) => setError((e as Error).message))
      .finally(() => setLoaded(true));
  }, [limit]);

  useEffect(() => {
    api
      .tools()
      .then((r) => setRisk(Object.fromEntries(r.tools.map((t) => [t.name, t.risk]))))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!active) return;
    load();
    const id = setInterval(load, 15_000);
    return () => clearInterval(id);
  }, [active, load]);

  useSocketMessages((m) => {
    if (m?.type !== "job_event" || typeof m.event?.jobId !== "string" || !m.event.jobId.startsWith("agent:")) return;
    const e = m.event;
    const p = (e.payload ?? {}) as Record<string, any>;
    const type = (e.type as string) || (p.type as string);
    const at = typeof e.at === "number" ? e.at : Date.now();
    if (Date.now() - at > 10 * 60_000) return; // replayed history; the REST log covers it
    if (type === "tool_use_start") {
      const key = `live:${p.toolUseId ?? `${p.name}:${at}`}`;
      setLive((prev) => (prev[key] ? prev : { ...prev, [key]: { key, toolName: String(p.name), startedAt: at, status: "RUN", input: p.input, live: true } }));
    } else if (type === "tool_result") {
      const key = `live:${p.toolUseId}`;
      setLive((prev) =>
        prev[key]
          ? { ...prev, [key]: { ...prev[key], status: p.isError ? "FAIL" : "OK", durationMs: p.durationMs, output: p.summary } }
          : prev,
      );
      if (active) setTimeout(load, 800);
    } else if (type === "approval_required" && p.approval) {
      const a = p.approval;
      setLive((prev) => {
        const hit = Object.values(prev).find((r) => r.toolName === a.toolName && r.status === "RUN");
        const key = hit?.key ?? `live:approval:${a.id}`;
        return { ...prev, [key]: { ...(hit ?? { key, toolName: a.toolName, startedAt: at, input: a.input, live: true }), status: "WAIT", risk: a.risk, policy: "ask" } };
      });
    } else if (type === "approval_resolved" && p.status !== "approved") {
      setLive((prev) => {
        const next = { ...prev };
        for (const r of Object.values(prev)) if (r.status === "WAIT") next[r.key] = { ...r, status: "DENY", policy: String(p.status) };
        return next;
      });
    }
  });

  const rows = useMemo(() => {
    const base = records.map((r) => fromRecord(r, risk[r.toolName]));
    const extra = Object.values(live)
      .filter((l) => !base.some((b) => b.toolName === l.toolName && Math.abs(b.startedAt - l.startedAt) < MATCH_WINDOW_MS))
      .map((l) => ({ ...l, risk: l.risk ?? risk[l.toolName] }));
    return [...base, ...extra].sort((a, b) => a.startedAt - b.startedAt).slice(-MAX_ROWS);
  }, [records, live, risk]);

  return { rows, error, load, loaded };
}

const GRID = "grid-cols-[80px_minmax(0,1fr)_32px_28px_40px_28px]";
const GRID_WIDE = "sm:grid-cols-[96px_minmax(0,1fr)_96px_72px_64px_72px]";

const STATUS_TEXT: Record<Status, string> = { RUN: "Running", WAIT: "Waiting", OK: "Done", FAIL: "Failed", DENY: "Denied" };

function StatusDot({ status }: { status: Status }) {
  const hot = status === "RUN" || status === "WAIT";
  const fail = status === "FAIL" || status === "DENY";
  return (
    <span
      aria-hidden
      className={cn("inline-block h-1.5 w-1.5 shrink-0 rounded-full", hot ? "pulse-dot bg-signal" : fail ? "bg-danger" : "bg-ok")}
    />
  );
}

/** Column header for the wide trace table. The narrow rail needs none. */
export function TraceHeader({ wide }: { wide?: boolean }) {
  return (
    <div className={cn("label grid h-8 shrink-0 items-center gap-1 border-b border-rule px-3 text-fg-3", GRID, wide && GRID_WIDE)} aria-hidden>
      <span>Time</span>
      <span>Tool</span>
      <span>Risk</span>
      <span>Policy</span>
      <span className="text-right">Took</span>
      <span className="text-right">Status</span>
    </div>
  );
}

/** One trace row; activating it expands the input and output. `wide` is the full table
 *  (time, tool, risk, policy, duration, status); otherwise a compact line for the rail:
 *  status light, tool, how often it repeated, duration, time. */
export function TraceRowView({ r, open: isOpen, onToggle, wide, count = 1 }: { r: TraceRow; open: boolean; onToggle: () => void; wide?: boolean; count?: number }) {
  const fail = r.status === "FAIL" || r.status === "DENY";
  const hot = r.status === "RUN" || r.status === "WAIT";
  const took = r.durationMs != null ? fmtMs(r.durationMs) : "…";
  const title = `${r.toolName} · risk ${r.risk ?? "?"} · policy ${r.policy ?? "?"} · ${STATUS_TEXT[r.status].toLowerCase()}`;
  return (
    <li className={cn("border-b border-rule last:border-b-0", fail && "bg-danger/[0.07]")}>
      {wide ? (
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={onToggle}
          title={title}
          className={cn("grid h-9 w-full items-center gap-1 px-3 text-left tabular-nums transition-state hover:bg-bg-1", GRID, GRID_WIDE, isOpen && "bg-bg-1")}
        >
          <span className="text-fg-3">{fmtClock(r.startedAt)}</span>
          <span className="truncate text-fg">{r.toolName}</span>
          <span className="truncate text-fg-3">{r.risk ?? "—"}</span>
          <span className="truncate text-fg-3">{r.policy ?? "—"}</span>
          <span className="truncate text-right text-fg-2">{took}</span>
          <span className={cn("flex items-center justify-end gap-1.5", hot ? "text-signal" : fail ? "text-danger" : "text-fg-2")}>
            <StatusDot status={r.status} />
            {STATUS_TEXT[r.status]}
          </span>
        </button>
      ) : (
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={onToggle}
          title={title}
          className={cn("flex h-9 w-full min-w-0 items-center gap-2.5 px-3.5 text-left tabular-nums transition-state hover:bg-bg-1", isOpen && "bg-bg-1")}
        >
          <StatusDot status={r.status} />
          <span className="sr-only">{STATUS_TEXT[r.status]}: </span>
          <span className={cn("min-w-0 flex-1 truncate", fail ? "text-danger" : "text-fg")}>
            {r.toolName}
            {count > 1 && <span className="text-fg-3"> ×{count}</span>}
          </span>
          <span className="shrink-0 text-fg-3">{took}</span>
          <span className="shrink-0 text-fg-3">{fmtClock(r.startedAt).slice(0, 5)}</span>
        </button>
      )}
      {isOpen && (
        <div className="flex flex-col gap-2 border-t border-rule px-3.5 py-3">
          <div className="font-sans text-[12px] text-fg-3">
            {fmtClock(r.startedAt)} · risk {r.risk ?? "?"} · policy {r.policy ?? "?"}
            {count > 1 ? ` · latest of ${count} identical calls` : ""}
            {r.live ? " · live" : ""}
          </div>
          <JsonView label="Input" value={r.input ?? null} maxHeight="max-h-48" />
          <JsonView label="Output" value={r.output ?? (r.status === "RUN" ? "(running)" : null)} maxHeight="max-h-48" />
        </div>
      )}
    </li>
  );
}

/** Back-to-back calls of one tool with the same outcome (a check that runs every minute,
 *  or one that fails every minute) fold into a single line with a count. A different
 *  tool, a different outcome, or a call still in flight starts a new line. */
export function foldRepeats(rows: TraceRow[]): { row: TraceRow; count: number }[] {
  const out: { row: TraceRow; count: number }[] = [];
  for (const r of rows) {
    const last = out[out.length - 1];
    const settled = r.status === "OK" || r.status === "FAIL" || r.status === "DENY";
    if (last && settled && last.row.toolName === r.toolName && last.row.status === r.status) {
      last.row = r;
      last.count++;
    } else out.push({ row: r, count: 1 });
  }
  return out;
}

/** Append-only tool-call log rail. Below 1280px it is a modal overlay:
 *  focus is trapped and Escape closes it. */
export function TraceRail({ open, onClose, overlay }: { open: boolean; onClose: () => void; overlay: boolean }) {
  const { rows, error, load } = useTraceRows(open);
  const groups = useMemo(() => foldRepeats(rows), [rows]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const stick = useRef(true);
  const [narrow, setNarrow] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1280px)");
    const on = () => setNarrow(!mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  const modal = overlay && narrow && open;
  useFocusTrap(panel, modal, onClose);

  // Append-only: keep pinned to the newest row unless the user scrolled up.
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [rows.length, open]);

  if (!open) return null;

  return (
    <>
      {overlay && <div aria-hidden className="enter-fade fixed inset-0 z-40 bg-black/55 backdrop-blur-[2px] xl:hidden" onClick={onClose} />}
      <aside
        ref={panel}
        aria-label="Trace"
        role={modal ? "dialog" : "complementary"}
        aria-modal={modal ? true : undefined}
        tabIndex={-1}
        className={cn(
          "glass-solid flex min-w-0 flex-col overflow-hidden rounded-[22px]",
          overlay
            ? "enter-pop fixed inset-y-2 right-2 z-50 w-[calc(100%-1rem)] max-w-[360px] xl:sticky xl:inset-y-auto xl:right-auto xl:top-3 xl:z-auto xl:my-3 xl:mr-3 xl:h-[calc(100dvh-1.5rem)] xl:w-[360px] xl:shrink-0"
            : "sticky top-3 my-3 mr-3 h-[calc(100dvh-1.5rem)] w-[360px] shrink-0",
        )}
      >
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-rule pl-4 pr-2">
          <span className="text-[13px] font-semibold text-fg">Live trace</span>
          <span className="num text-[12px] text-fg-3">{rows.length} calls</span>
          <div className="ml-auto flex items-center">
            <button
              type="button"
              onClick={load}
              aria-label="Refresh trace"
              title="Refresh"
              className="grid h-8 w-8 place-items-center rounded-full text-fg-3 transition-state hover:bg-bg-2 hover:text-fg"
            >
              <RefreshCw size={16} strokeWidth={1.5} aria-hidden />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close the trace"
              title="Close"
              className="grid h-8 w-8 place-items-center rounded-full text-fg-3 transition-state hover:bg-bg-2 hover:text-fg"
            >
              <PanelRightClose size={16} strokeWidth={1.5} aria-hidden />
            </button>
          </div>
        </div>
        {error && (
          <div role="alert" className="shrink-0 border-b border-danger/35 bg-danger/10 px-4 py-2 text-[12px] text-fg">
            Could not load the trace: {error}
          </div>
        )}
        <div
          ref={scroller}
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
          className="min-h-0 flex-1 overflow-y-auto"
        >
          {rows.length === 0 && !error && <p className="px-4 py-6 text-[13px] text-fg-3">Nothing yet. Every tool JARVIS runs shows up here as it happens.</p>}
          <ol className="mono text-[11px]">
            {groups.map(({ row: r, count }) => (
              <TraceRowView key={r.key} r={r} count={count} open={expanded === r.key} onToggle={() => setExpanded(expanded === r.key ? null : r.key)} />
            ))}
          </ol>
        </div>
      </aside>
    </>
  );
}
