"use client";
// App shell: 56px nav rail | header + main | 360px collapsible trace rail.
// Mobile: four bottom tabs + More. Cmd/Ctrl+K opens the command bar.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Command, PanelRightOpen } from "lucide-react";
import type { SystemInfo } from "@jarvis/shared";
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
  const agent = useAgentState();

  useEffect(() => {
    registerSW();
    let alive = true;
    const tick = () =>
      api
        .system()
        .then((s) => alive && setSys(s))
        .catch(() => {});
    tick();
    const id = setInterval(tick, 5000);
    return () => {
      alive = false;
      clearInterval(id);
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
              <AgentState
                phase={pending > 0 ? "waiting" : agent.phase}
                label={pending > 0 && agent.phase !== "waiting" ? `WAITING FOR APPROVAL (${pending})` : agent.label}
                elapsedMs={agent.elapsedMs}
                onOpenApprovals={() => openCommand("")}
              />
            </div>
            <SystemBadge sys={sys} />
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
      ? `${provider.label}${provider.model ? ` · ${shortModel(provider.model)}` : ""}`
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

function shortModel(m: string) {
  return m.replace(/^claude-/, "").replace(/-\d{8}$/, "");
}
