"use client";
// App shell. Desktop: a floating glass sidebar (brand + status, search, navigation,
// usage) and the page; no top bar. Phones: a slim top bar and four bottom tabs + More.
// The live trace is a panel on the right, off by default. Cmd/Ctrl+K opens search.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Search } from "lucide-react";
import { findModel, type SubscriptionUsage, type SystemInfo } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useGlobalEvents } from "@/lib/ws";
import { registerSW } from "@/lib/push";
import { useAgentState } from "@/lib/agent-state";
import { cn, Orb, type OrbPhase } from "./primitives";
import { Sidebar, MobileTabs } from "./shell/NavRail";
import { AgentState, agentStateText } from "./shell/AgentState";
import { CommandBar } from "./shell/CommandBar";
import { SchoolChip, useSchoolChipStatus } from "./shell/SchoolChip";
import { TraceRail } from "./shell/TraceRail";

const TRACE_KEY = "jarvis.traceOpen";
const WIDE = "(min-width: 1280px)";

export function Shell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() || "/";
  const [sys, setSys] = useState<SystemInfo | null>(null);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState("");
  const [traceOpen, setTraceOpen] = useState(false);
  /** The daemon stopped answering (two polls in a row): everything on screen is stale. */
  const [down, setDown] = useState(false);
  const agent = useAgentState();
  /** School mode: null until the module is connected (then the chip shows). */
  const school = useSchoolChipStatus();

  useEffect(() => {
    registerSW();
    let alive = true;
    let misses = 0;
    const tick = () => {
      if (document.visibilityState !== "visible") return; // no polling behind a hidden tab
      api
        .system()
        .then((s) => {
          if (!alive) return;
          misses = 0;
          setDown(false);
          setSys(s);
        })
        .catch(() => {
          if (alive && ++misses >= 2) setDown(true);
        });
    };
    tick();
    const id = setInterval(tick, 5000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      alive = false;
      clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);

  // Keep the approvals badge fresh without waiting for the 5s poll.
  useGlobalEvents(["approval"], () => {
    api
      .system()
      .then(setSys)
      .catch(() => {});
  });

  // The trace is opt-in: it opens only if it was left open on a wide screen.
  useEffect(() => {
    const wide = window.matchMedia(WIDE).matches;
    setTraceOpen(wide && localStorage.getItem(TRACE_KEY) === "1");
  }, []);
  const toggleTrace = useCallback((v?: boolean) => {
    setTraceOpen((cur) => {
      const next = v ?? !cur;
      if (window.matchMedia(WIDE).matches) localStorage.setItem(TRACE_KEY, next ? "1" : "0");
      return next;
    });
  }, []);
  useEffect(() => {
    if (!window.matchMedia(WIDE).matches) setTraceOpen(false);
  }, [pathname]);

  const openCommand = useCallback((q = "") => {
    setCmdQuery(q);
    setCmdOpen(true);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdQuery("");
        setCmdOpen((v) => !v);
      } else if (e.key === "Escape" && traceOpen && !cmdOpen && !window.matchMedia(WIDE).matches) {
        setTraceOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [traceOpen, cmdOpen]);

  // Prefer the live WS-derived count; fall back to the polled system count.
  const pending = Math.max(agent.pendingCount, agent.pending.length ? 0 : sys?.pendingApprovals ?? 0);
  const phase: OrbPhase = down ? "offline" : pending > 0 ? "waiting" : agent.phase;
  const status = down ? (
    <div role="status" className="text-[12px] leading-none text-danger">
      Offline
    </div>
  ) : (
    <AgentState
      phase={pending > 0 ? "waiting" : agent.phase}
      label={agentStateText(agent.phase, agent.tool, pending)}
      elapsedMs={agent.elapsedMs}
      onOpenApprovals={() => openCommand("")}
    />
  );

  return (
    <div className="flex min-h-dvh w-full min-w-0">
      <Sidebar
        pathname={pathname}
        pending={pending}
        phase={phase}
        status={status}
        chip={down ? null : <SchoolChip status={school} className="mb-3" />}
        usage={down ? null : <UsageCard sys={sys} />}
        onCommand={() => openCommand("")}
        traceOpen={traceOpen}
        onToggleTrace={() => toggleTrace()}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Phones only: the sidebar carries all of this on larger screens. */}
        <header className="safe-top sticky top-0 z-20 px-3 pt-2 md:hidden">
          <div className="glass flex h-12 min-w-0 items-center gap-3 rounded-2xl px-3">
            <Link href="/" aria-label="JARVIS home" className="flex shrink-0 items-center gap-2.5">
              <Orb phase={phase} size={24} />
              <span className="text-[13px] font-semibold tracking-[0.16em] text-fg">JARVIS</span>
            </Link>
            <div className="min-w-0 flex-1">{status}</div>
            {!down && <SchoolChip status={school} compact />}
            <button
              type="button"
              onClick={() => openCommand("")}
              aria-label="Search and commands"
              className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-fg-2 transition-state hover:bg-bg-2 hover:text-fg"
            >
              <Search size={18} strokeWidth={1.75} aria-hidden />
            </button>
          </div>
        </header>

        {down && (
          <div role="alert" className="mx-4 mt-4 rounded-xl border border-danger/35 bg-danger/10 px-4 py-2.5 text-[13px] text-fg md:mx-8 md:mt-6">
            JARVIS is not answering, so what is on screen may be out of date. Retrying every 5 seconds. To start it, run <span className="mono">jarvis</span> in Terminal.
          </div>
        )}

        <main className="min-w-0 flex-1 px-4 pb-28 pt-4 md:px-8 md:py-8">{children}</main>
      </div>

      <TraceRail open={traceOpen} onClose={() => toggleTrace(false)} overlay />

      <MobileTabs pathname={pathname} pending={pending} onToggleTrace={() => toggleTrace()} />

      <CommandBar open={cmdOpen} onClose={() => setCmdOpen(false)} pending={agent.pending} initialQuery={cmdQuery} />
    </div>
  );
}

const USAGE_WINDOWS: Array<[key: string, label: string]> = [
  ["five_hour", "5-hour"],
  ["seven_day", "7-day"],
];

/** Foot of the sidebar: which model is answering, and how much of the Claude allowance
 *  is used (one bar per window; accent from 90%, where scheduled heartbeats stand down). */
function UsageCard({ sys }: { sys: SystemInfo | null }) {
  if (!sys) return <div className="px-3 py-2 text-[12px] text-fg-3">Connecting…</div>;
  const provider = sys.provider;
  const ready = provider ? provider.ready : sys.claudeOk;
  const model = provider?.model ? findModel(provider.model)?.label ?? provider.model.replace(/^claude-/, "") : provider?.label ?? "Claude Code";
  const rows = usageRows(sys.subscriptionUsage);
  return (
    <Link
      href="/settings/#agent"
      title={provider?.detail ?? provider?.reason ?? "Model settings"}
      aria-label={
        ready
          ? `Model: ${model}. ${rows.map((r) => `${r.label} allowance ${r.pct} percent used`).join(". ")}. Open model settings.`
          : "No model is connected. Open settings."
      }
      className="block rounded-xl px-3 py-2.5 transition-state hover:bg-bg-1"
    >
      <div className="flex items-center gap-2">
        <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-full", ready ? "bg-ok shadow-[0_0_8px_var(--ok)]" : "bg-danger")} />
        <span className={cn("min-w-0 flex-1 truncate text-[12px] font-medium", ready ? "text-fg" : "text-danger")}>{ready ? model : "No model connected"}</span>
      </div>
      {ready && rows.length > 0 && (
        <div className="mt-2.5 flex flex-col gap-2">
          {rows.map((r) => (
            <div key={r.key} className="flex items-center gap-2 text-[11px] text-fg-3" title={r.title}>
              <span className="w-11 shrink-0">{r.label}</span>
              <span aria-hidden className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[rgb(0_0_0/0.4)] shadow-[inset_0_1px_1px_rgb(0_0_0/0.6)]">
                <span
                  className={cn("block h-full rounded-full", r.pct >= 90 ? "bg-signal" : "bg-[linear-gradient(90deg,rgb(255_255_255/0.35),rgb(255_255_255/0.7))]")}
                  style={{ width: `${Math.min(100, Math.max(r.pct > 0 ? 4 : 0, r.pct))}%` }}
                />
              </span>
              <span className={cn("num w-8 shrink-0 text-right", r.pct >= 90 ? "text-signal" : "text-fg-2")}>{r.pct}%</span>
            </div>
          ))}
        </div>
      )}
    </Link>
  );
}

function usageRows(usage: SubscriptionUsage | null | undefined) {
  if (!usage) return [];
  const now = Date.now();
  const until = (t: number) => {
    const m = Math.max(1, Math.round((t - now) / 60_000));
    return m < 90 ? `${m} min` : m < 48 * 60 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`;
  };
  return USAGE_WINDOWS.flatMap(([key, label]) => {
    const w = usage.windows[key];
    if (!w) return [];
    // A window whose reset time has passed is a fresh window: the old figure no longer applies.
    const live = w.resetsAt === null || w.resetsAt > now;
    const pct = live ? Math.round(w.utilization * 100) : 0;
    const title = `${label} allowance: ${pct}% used${live && w.resetsAt ? `, resets in ${until(w.resetsAt)}` : ""}`;
    return [{ key, label, pct, title }];
  });
}
