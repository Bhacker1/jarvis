"use client";
// App shell: 56px nav rail | header + main | 360px collapsible trace rail.
// Mobile: four bottom tabs + More. Cmd/Ctrl+K opens the command bar.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Command, PanelRightOpen } from "lucide-react";
import { findModel, type SubscriptionUsage, type SystemInfo } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useGlobalEvents } from "@/lib/ws";
import { registerSW } from "@/lib/push";
import { useAgentState } from "@/lib/agent-state";
import { cn, Kbd } from "./primitives";
import { NavRail, MobileTabs } from "./shell/NavRail";
import { AgentState } from "./shell/AgentState";
import { CommandBar } from "./shell/CommandBar";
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

  // Trace rail: remembered on wide screens; always starts closed on narrow ones.
  useEffect(() => {
    const wide = window.matchMedia(WIDE).matches;
    const pref = localStorage.getItem(TRACE_KEY);
    setTraceOpen(wide && pref !== "0");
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

  return (
    <div className="flex min-h-dvh w-full min-w-0">
      <NavRail pathname={pathname} pending={pending} />

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="safe-top sticky top-0 z-20 border-b border-rule bg-bg">
          <div className="flex h-10 min-w-0 items-center gap-3 px-3 md:px-4">
            <Link href="/" className="mono shrink-0 text-[13px] font-semibold text-fg md:hidden" aria-label="JARVIS home">
              J/2
            </Link>
            <div className="min-w-0 flex-1">
              {down ? (
                <span className="label text-signal" role="status">
                  [OFFLINE]
                </span>
              ) : (
                <AgentState
                  phase={pending > 0 ? "waiting" : agent.phase}
                  label={pending > 0 && agent.phase !== "waiting" ? `WAITING FOR APPROVAL (${pending})` : agent.label}
                  elapsedMs={agent.elapsedMs}
                  onOpenApprovals={() => openCommand("")}
                />
              )}
            </div>
            {!down && <UsageMeter usage={sys?.subscriptionUsage} />}
            {!down && <SystemBadge sys={sys} />}
            <button
              type="button"
              onClick={() => openCommand("")}
              aria-label="Open command bar"
              aria-keyshortcuts="Meta+K Control+K"
              className="flex h-8 shrink-0 items-center gap-2 border border-rule-strong px-2 text-fg-2 transition-state hover:bg-bg-1 hover:text-fg"
            >
              <Command size={16} strokeWidth={1.5} aria-hidden />
              <span className="hidden items-center gap-1 sm:flex">
                <Kbd>⌘</Kbd>
                <Kbd>K</Kbd>
              </span>
            </button>
            <button
              type="button"
              onClick={() => toggleTrace()}
              aria-label={traceOpen ? "Hide trace" : "Show trace"}
              aria-pressed={traceOpen}
              title="Trace"
              className={cn(
                "flex h-8 shrink-0 items-center gap-2 border px-2 transition-state hover:bg-bg-1",
                traceOpen ? "border-fg-3 text-fg" : "border-rule-strong text-fg-2",
              )}
            >
              <PanelRightOpen size={16} strokeWidth={1.5} aria-hidden />
              <span className="label hidden lg:inline">Trace</span>
            </button>
          </div>
          {down && (
            <div role="alert" className="border-t border-signal px-3 py-1.5 text-[12px] text-fg md:px-4">
              The JARVIS daemon is not answering, so what is on screen may be out of date. Retrying every 5 seconds. To start it, run <span className="mono">jarvis</span> in Terminal.
            </div>
          )}
        </header>

        <main className="min-w-0 flex-1 px-4 py-6 pb-24 md:px-8 md:pb-10">{children}</main>
      </div>

      <TraceRail open={traceOpen} onClose={() => toggleTrace(false)} overlay />

      <MobileTabs pathname={pathname} pending={pending} />

      <CommandBar open={cmdOpen} onClose={() => setCmdOpen(false)} pending={agent.pending} initialQuery={cmdQuery} />
    </div>
  );
}

function SystemBadge({ sys }: { sys: SystemInfo | null }) {
  if (!sys)
    return (
      <span className="label hidden shrink-0 text-fg-3 sm:inline" role="status">
        [CONNECTING]
      </span>
    );
  const provider = sys.provider;
  const ready = provider ? provider.ready : sys.claudeOk;
  const label = provider
    ? provider.ready
      ? provider.model
        ? `${findModel(provider.model)?.label ?? shortModel(provider.model)} · ${provider.label}`
        : provider.label
      : "No provider"
    : sys.claudeOk
      ? "Claude Code"
      : "Claude offline";
  const title = [provider?.detail ?? provider?.reason ?? "", `${(sys.freeMemBytes / 1e9).toFixed(1)} GB free`, `${sys.runningJobs} running · ${sys.queuedJobs} queued`]
    .filter(Boolean)
    .join(" · ");
  return (
    <Link
      href="/settings/#agent"
      title={title}
      aria-label={`Provider: ${label}${ready ? "" : " (not ready)"}. Open settings.`}
      className={cn(
        "label hidden h-8 min-w-0 max-w-[260px] shrink items-center gap-2 px-2 transition-state hover:bg-bg-1 sm:flex",
        ready ? "text-fg-2" : "text-fg outline outline-1 -outline-offset-1 outline-signal",
      )}
    >
      <span aria-hidden className={cn("inline-block h-2 w-2 shrink-0", ready ? "bg-fg-2" : "bg-signal")} />
      <span className="min-w-0 truncate">{label}</span>
      <span className="hidden shrink-0 text-fg-3 lg:inline">{(sys.freeMemBytes / 1e9).toFixed(1)}GB</span>
    </Link>
  );
}

const USAGE_WINDOWS: Array<[key: string, label: string, name: string]> = [
  ["five_hour", "5H", "5-hour"],
  ["seven_day", "7D", "7-day"],
];

/** Claude subscription allowance, as the CLI last reported it: one bar per window.
 *  Grey while there is room, signal from 90% (where scheduled heartbeats stand down). */
function UsageMeter({ usage }: { usage: SubscriptionUsage | null | undefined }) {
  if (!usage) return null;
  const now = Date.now();
  const rows = USAGE_WINDOWS.flatMap(([key, label, name]) => {
    const w = usage.windows[key];
    if (!w) return [];
    // A window whose reset time has passed is a fresh window: the old figure no longer applies.
    const pct = w.resetsAt !== null && w.resetsAt <= now ? 0 : Math.round(w.utilization * 100);
    return [{ key, label, name, pct, resetsAt: w.resetsAt !== null && w.resetsAt > now ? w.resetsAt : null }];
  });
  if (!rows.length) return null;
  const until = (t: number) => {
    const m = Math.max(1, Math.round((t - now) / 60_000));
    return m < 90 ? `${m} min` : m < 48 * 60 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`;
  };
  const title = [
    ...rows.map((r) => `${r.name} allowance: ${r.pct}% used${r.resetsAt ? `, resets in ${until(r.resetsAt)}` : ""}`),
    `Read ${until(now + (now - usage.observedAt))} ago, from the last turn JARVIS ran.`,
  ].join("\n");
  return (
    <Link
      href="/settings/#agent"
      title={title}
      aria-label={`Claude subscription usage. ${rows.map((r) => `${r.name}: ${r.pct} percent used`).join(". ")}. Open settings.`}
      className="mono flex h-8 shrink-0 items-center gap-3 px-1 text-[11px] text-fg-3 transition-state hover:bg-bg-1"
    >
      {rows.map((r) => (
        <span key={r.key} className={cn("flex items-center gap-1.5", r.pct >= 90 && "text-signal")}>
          <span>{r.label}</span>
          <span aria-hidden className="hidden h-2 w-10 border border-rule-strong sm:block">
            <span className={cn("block h-full", r.pct >= 90 ? "bg-signal" : "bg-fg-3")} style={{ width: `${Math.min(100, r.pct)}%` }} />
          </span>
          <span className={r.pct >= 90 ? "text-signal" : "text-fg-2"}>{r.pct}%</span>
        </span>
      ))}
    </Link>
  );
}

function shortModel(m: string) {
  return m.replace(/^claude-/, "").replace(/-\d{8}$/, "");
}
