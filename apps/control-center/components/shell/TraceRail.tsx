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

const RISK_ABBR: Record<string, string> = { read: "READ", write: "WRIT", send: "SEND", destructive: "DSTR", shell: "SHEL" };
const POLICY_ABBR: Record<string, string> = { auto: "AUTO", ask: "ASK", deny: "DENY", approved: "APRV", denied: "DNYD" };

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
const GRID_WIDE = "sm:grid-cols-[96px_minmax(0,1fr)_96px_72px_64px_56px]";

/** Column header for TraceRowView lists. */
export function TraceHeader({ wide }: { wide?: boolean }) {
  return (
    <div className={cn("label grid h-6 shrink-0 items-center gap-1 border-b border-rule px-2 text-fg-3", GRID, wide && GRID_WIDE)} aria-hidden>
      <span>Time</span>
      <span>Tool</span>
      <span>Risk</span>
      <span>{wide ? "Policy" : "Pol"}</span>
      <span className="text-right">ms</span>
      <span className="text-right">{wide ? "Status" : "St"}</span>
    </div>
  );
}

/** One trace row: `HH:MM:SS.mmm tool risk policy ms status`; activating it
 *  expands the input/output JsonViews. `wide` = unabbreviated columns on sm+. */
export function TraceRowView({ r, open: isOpen, onToggle, wide }: { r: TraceRow; open: boolean; onToggle: () => void; wide?: boolean }) {
  const fail = r.status === "FAIL" || r.status === "DENY";
  const hot = r.status === "RUN" || r.status === "WAIT";
  const riskText = r.risk ? (wide ? r.risk.toUpperCase() : (RISK_ABBR[r.risk] ?? r.risk.slice(0, 4).toUpperCase())) : "—";
  const policyText = r.policy ? (wide ? r.policy.toUpperCase() : (POLICY_ABBR[r.policy] ?? r.policy.slice(0, 4).toUpperCase())) : "—";
  return (
    <li className={cn("border-b border-rule", fail && "outline outline-1 -outline-offset-1 outline-signal")}>
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={onToggle}
        title={`${r.toolName} · risk ${r.risk ?? "?"} · policy ${r.policy ?? "?"} · ${r.status}`}
        className={cn(
          "grid h-8 w-full items-center gap-1 px-2 text-left tabular-nums transition-state hover:bg-bg-1",
          GRID,
          wide && GRID_WIDE,
          isOpen && "bg-bg-1",
        )}
      >
        <span className="text-fg-3">{fmtClock(r.startedAt)}</span>
        <span className="truncate text-fg">{r.toolName}</span>
        <span className="truncate text-fg-3">{riskText}</span>
        <span className="truncate text-fg-3">{policyText}</span>
        <span className="truncate text-right text-fg-2">{r.durationMs != null ? fmtMs(r.durationMs) : "…"}</span>
        <span className={cn("text-right", hot ? "text-signal" : fail ? "text-fg" : "text-fg-2")}>{r.status}</span>
      </button>
      {isOpen && (
        <div className="flex flex-col gap-2 border-t border-rule bg-bg px-2 py-2">
          <div className="text-fg-3">
            {r.toolName} · risk {r.risk ?? "?"} · policy {r.policy ?? "?"} · {r.status}
            {r.live ? " · live" : ""}
          </div>
          <JsonView label="Input" value={r.input ?? null} maxHeight="max-h-48" />
          <JsonView label="Output" value={r.output ?? (r.status === "RUN" ? "(running)" : null)} maxHeight="max-h-48" />
        </div>
      )}
    </li>
  );
}

/** Append-only tool-call log rail. Below 1280px it is a modal overlay:
 *  focus is trapped and Escape closes it. */
export function TraceRail({ open, onClose, overlay }: { open: boolean; onClose: () => void; overlay: boolean }) {
  const { rows, error, load } = useTraceRows(open);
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
      {overlay && <div aria-hidden className="enter-fade fixed inset-0 z-40 bg-black/70 xl:hidden" onClick={onClose} />}
      <aside
        ref={panel}
        aria-label="Trace"
        role={modal ? "dialog" : "complementary"}
        aria-modal={modal ? true : undefined}
        tabIndex={-1}
        className={cn(
          "flex min-w-0 flex-col border-l border-rule bg-bg",
          overlay
            ? "enter-fade fixed inset-y-0 right-0 z-50 w-full max-w-[360px] xl:sticky xl:top-0 xl:bottom-auto xl:right-auto xl:z-auto xl:h-dvh xl:w-[360px] xl:shrink-0"
            : "sticky top-0 h-dvh w-[360px] shrink-0",
        )}
      >
        <div className="safe-top flex h-10 shrink-0 items-center gap-2 border-b border-rule pl-3 pr-1">
          <span className="label text-fg-2">Trace</span>
          <span className="label num text-fg-3">{rows.length}</span>
          <div className="ml-auto flex items-center">
            <button
              type="button"
              onClick={load}
              aria-label="Refresh trace"
              title="Refresh"
              className="grid h-8 w-8 place-items-center text-fg-3 transition-state hover:bg-bg-1 hover:text-fg"
            >
              <RefreshCw size={16} strokeWidth={1.5} aria-hidden />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Collapse trace"
              title="Collapse trace"
              className="grid h-8 w-8 place-items-center text-fg-3 transition-state hover:bg-bg-1 hover:text-fg"
            >
              <PanelRightClose size={16} strokeWidth={1.5} aria-hidden />
            </button>
          </div>
        </div>
        <TraceHeader />
        {error && (
          <div role="alert" className="mono shrink-0 border-b border-rule px-2 py-1 text-[11px] text-fg outline outline-1 -outline-offset-1 outline-signal">
            <span className="text-signal">[FAILED]</span> {error}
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
          {rows.length === 0 && !error && <p className="mono px-2 py-4 text-[11px] text-fg-3">No tool calls yet.</p>}
          <ol className="mono text-[11px]">
            {rows.map((r) => (
              <TraceRowView key={r.key} r={r} open={expanded === r.key} onToggle={() => setExpanded(expanded === r.key ? null : r.key)} />
            ))}
          </ol>
        </div>
      </aside>
    </>
  );
}
