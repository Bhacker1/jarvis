"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { AnimatePresence, motion } from "framer-motion";
import {
  LayoutDashboard,
  TerminalSquare,
  Sparkles,
  Activity,
  Workflow,
  Plug,
  Brain,
  Briefcase,
  HeartPulse,
  ListChecks,
  Settings,
  Cpu,
  MoreHorizontal,
  ShieldAlert,
  X,
} from "lucide-react";
import type { SystemInfo } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useGlobalEvents } from "@/lib/ws";
import { registerSW } from "@/lib/push";
import { cn } from "./ui";

type NavItem = { href: string; label: string; short?: string; icon: React.ComponentType<{ size?: number; className?: string }> };

const NAV: NavItem[] = [
  { href: "/", label: "Dashboard", icon: LayoutDashboard },
  { href: "/jarvis", label: "JARVIS", icon: Sparkles },
  { href: "/pulse", label: "Pulse", icon: Activity },
  { href: "/protocols", label: "Protocols", icon: Workflow },
  { href: "/connectors", label: "Connectors", icon: Plug },
  { href: "/memory", label: "Memory", icon: Brain },
  { href: "/code", label: "Claude Code", short: "Code", icon: TerminalSquare },
  { href: "/business", label: "Business", icon: Briefcase },
  { href: "/health", label: "Health", icon: HeartPulse },
  { href: "/tasks", label: "Tasks", icon: ListChecks },
  { href: "/settings", label: "Settings", icon: Settings },
];

/** Mobile bottom tabs: JARVIS · Pulse · Protocols · Connectors · Dashboard; "More" opens the rest. */
const MOBILE_TABS = ["/jarvis", "/pulse", "/protocols", "/connectors", "/"];

function isActive(pathname: string, href: string) {
  if (href === "/") return pathname === "/";
  // /chat is the Mark I page; keep it under the JARVIS tab visually.
  if (href === "/jarvis" && pathname.startsWith("/chat")) return true;
  return pathname.startsWith(href);
}

export function Shell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() || "/";
  const [sys, setSys] = useState<SystemInfo | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);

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

  useEffect(() => {
    setMoreOpen(false);
  }, [pathname]);

  const pending = sys?.pendingApprovals ?? 0;
  const mobileTabs = MOBILE_TABS.map((h) => NAV.find((n) => n.href === h)!).filter(Boolean);
  const moreItems = NAV.filter((n) => !MOBILE_TABS.includes(n.href));
  const moreActive = moreItems.some((n) => isActive(pathname, n.href));

  return (
    <div className="flex min-h-screen">
      {/* Desktop sidebar */}
      <aside className="safe-top hidden w-60 shrink-0 flex-col border-r border-white/5 px-3 py-5 md:flex">
        <Link href="/jarvis" className="mb-8 flex items-center gap-2 px-2">
          <Logo />
          <div>
            <div className="text-sm font-semibold leading-tight text-white">JARVIS</div>
            <div className="text-[10px] uppercase tracking-widest text-zinc-500">Mark II</div>
          </div>
        </Link>
        <nav className="flex flex-col gap-1">
          {NAV.map((n) => {
            const active = isActive(pathname, n.href);
            return (
              <Link
                key={n.href}
                href={n.href}
                className={cn(
                  "flex items-center gap-3 rounded-xl px-3 py-2 text-sm transition",
                  active ? "bg-white/10 text-white" : "text-zinc-400 hover:bg-white/5 hover:text-zinc-200",
                )}
              >
                <n.icon size={18} className={active ? "text-indigo-300" : ""} />
                <span className="flex-1">{n.label}</span>
                {n.href === "/jarvis" && pending > 0 && <ApprovalsBadge n={pending} />}
              </Link>
            );
          })}
        </nav>
        <div className="mt-auto px-2 pt-6">
          <SystemBadge sys={sys} />
        </div>
      </aside>

      {/* Main */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="safe-top sticky top-0 z-20 flex items-center justify-between border-b border-white/5 bg-[#0b0f17]/70 px-4 py-3 backdrop-blur md:px-8">
          <Link href="/jarvis" className="flex items-center gap-2 md:hidden">
            <Logo small />
            <span className="font-semibold text-white">JARVIS</span>
          </Link>
          <div className="hidden md:block" />
          <div className="flex items-center gap-3">
            {pending > 0 && (
              <Link
                href="/jarvis"
                className="flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2.5 py-1 text-xs text-amber-200 md:hidden"
              >
                <ShieldAlert size={13} /> {pending}
              </Link>
            )}
            <SystemBadge sys={sys} compact />
          </div>
        </header>

        <main className="flex-1 px-4 py-6 pb-24 md:px-8 md:pb-10">{children}</main>
      </div>

      {/* Mobile bottom tabs */}
      <nav className="safe-bottom fixed inset-x-0 bottom-0 z-30 flex items-stretch justify-around border-t border-white/10 bg-[#0b0f17]/90 backdrop-blur md:hidden">
        {mobileTabs.map((n) => {
          const active = isActive(pathname, n.href);
          return (
            <Link
              key={n.href}
              href={n.href}
              className={cn(
                "relative flex flex-1 flex-col items-center gap-0.5 py-2.5 text-[10px]",
                active ? "text-indigo-300" : "text-zinc-500",
              )}
            >
              <n.icon size={20} />
              {n.short ?? n.label}
              {n.href === "/jarvis" && pending > 0 && (
                <span className="absolute right-1/2 top-1.5 -mr-5 grid h-4 min-w-4 place-items-center rounded-full bg-amber-400 px-1 text-[9px] font-bold text-black">
                  {pending}
                </span>
              )}
            </Link>
          );
        })}
        <button
          onClick={() => setMoreOpen(true)}
          aria-label="More"
          className={cn(
            "flex flex-1 flex-col items-center gap-0.5 py-2.5 text-[10px]",
            moreActive ? "text-indigo-300" : "text-zinc-500",
          )}
        >
          <MoreHorizontal size={20} />
          More
        </button>
      </nav>

      {/* Mobile "More" sheet */}
      <AnimatePresence>
        {moreOpen && (
          <>
            <motion.div
              className="fixed inset-0 z-40 bg-black/60 md:hidden"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setMoreOpen(false)}
            />
            <motion.div
              role="dialog"
              aria-label="More sections"
              className="safe-bottom fixed inset-x-0 bottom-0 z-50 rounded-t-3xl border-t border-white/10 bg-[#0e131d] px-4 pb-6 pt-3 md:hidden"
              initial={{ y: 60, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 60, opacity: 0 }}
              transition={{ type: "spring", stiffness: 380, damping: 34 }}
            >
              <div className="mb-2 flex items-center justify-between px-1">
                <span className="text-xs font-semibold uppercase tracking-wider text-zinc-500">More</span>
                <button onClick={() => setMoreOpen(false)} aria-label="Close" className="rounded-lg p-1 text-zinc-400">
                  <X size={16} />
                </button>
              </div>
              <div className="grid grid-cols-3 gap-2">
                {moreItems.map((n) => {
                  const active = isActive(pathname, n.href);
                  return (
                    <Link
                      key={n.href}
                      href={n.href}
                      className={cn(
                        "flex flex-col items-center gap-1.5 rounded-2xl border px-2 py-3 text-xs",
                        active
                          ? "border-indigo-400/30 bg-indigo-500/10 text-indigo-200"
                          : "border-white/5 bg-white/[0.03] text-zinc-300",
                      )}
                    >
                      <n.icon size={20} />
                      {n.label}
                    </Link>
                  );
                })}
              </div>
              <div className="mt-4 px-1">
                <SystemBadge sys={sys} />
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </div>
  );
}

function Logo({ small }: { small?: boolean }) {
  return (
    <div
      className={cn(
        "grid place-items-center rounded-xl bg-gradient-to-br from-indigo-400 to-violet-600 font-bold text-white shadow-lg shadow-indigo-500/30",
        small ? "h-7 w-7 rounded-lg text-xs" : "h-9 w-9",
      )}
    >
      J
    </div>
  );
}

function ApprovalsBadge({ n }: { n: number }) {
  return (
    <span
      title={`${n} pending approval${n === 1 ? "" : "s"}`}
      className="grid h-5 min-w-5 place-items-center rounded-full bg-amber-400 px-1.5 text-[10px] font-bold text-black"
    >
      {n}
    </span>
  );
}

function SystemBadge({ sys, compact }: { sys: SystemInfo | null; compact?: boolean }) {
  if (!sys)
    return (
      <span className="flex items-center gap-2 text-xs text-zinc-500">
        <span className="h-2 w-2 rounded-full bg-zinc-600" /> connecting…
      </span>
    );
  const memGb = (sys.freeMemBytes / 1e9).toFixed(1);
  const provider = sys.provider;
  const ready = provider ? provider.ready : sys.claudeOk;
  const label = provider
    ? provider.ready
      ? `${provider.label}${provider.model ? ` · ${shortModel(provider.model)}` : ""}`
      : "No provider"
    : sys.claudeOk
      ? "Claude Code ready"
      : "Claude offline";
  const title = provider?.detail ?? provider?.reason ?? "";
  return (
    <div className={cn("flex items-center gap-3 text-xs text-zinc-400", compact ? "" : "flex-col items-start gap-2")}>
      <Link href="/settings" className="flex items-center gap-1.5 hover:text-zinc-200" title={title}>
        <span className={cn("h-2 w-2 rounded-full", ready ? "bg-emerald-400" : "bg-red-400")} />
        <span className={compact ? "hidden sm:inline" : ""}>{label}</span>
      </Link>
      {!compact && (
        <>
          <span className="flex items-center gap-1.5">
            <Cpu size={13} /> {sys.runningJobs} running · {sys.queuedJobs} queued
          </span>
          {sys.connectorsTotal != null && (
            <Link href="/connectors" className="hover:text-zinc-200">
              {sys.connectorsReady ?? 0}/{sys.connectorsTotal} connectors ready
            </Link>
          )}
          <span className="text-zinc-500">{memGb} GB free</span>
        </>
      )}
      {compact && <span className="hidden text-zinc-500 md:inline">{memGb} GB free</span>}
    </div>
  );
}

function shortModel(m: string) {
  return m.replace(/^claude-/, "").replace(/-\d{8}$/, "");
}
