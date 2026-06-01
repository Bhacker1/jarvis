"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  LayoutDashboard,
  TerminalSquare,
  MessageSquareText,
  Briefcase,
  HeartPulse,
  ListChecks,
  Settings,
  Cpu,
} from "lucide-react";
import type { SystemInfo } from "@jarvis/shared";
import { api } from "@/lib/api";
import { registerSW } from "@/lib/push";
import { cn } from "./ui";

const NAV = [
  { href: "/", label: "Dashboard", icon: LayoutDashboard },
  { href: "/code", label: "Claude Code", icon: TerminalSquare },
  { href: "/chat", label: "Chat", icon: MessageSquareText },
  { href: "/business", label: "Business", icon: Briefcase },
  { href: "/health", label: "Health", icon: HeartPulse },
  { href: "/tasks", label: "Tasks", icon: ListChecks },
  { href: "/settings", label: "Settings", icon: Settings },
];

function isActive(pathname: string, href: string) {
  if (href === "/") return pathname === "/";
  return pathname.startsWith(href);
}

export function Shell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() || "/";
  const [sys, setSys] = useState<SystemInfo | null>(null);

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

  return (
    <div className="flex min-h-screen">
      {/* Desktop sidebar */}
      <aside className="safe-top hidden w-60 shrink-0 flex-col border-r border-white/5 px-3 py-5 md:flex">
        <div className="mb-8 flex items-center gap-2 px-2">
          <div className="grid h-9 w-9 place-items-center rounded-xl bg-gradient-to-br from-indigo-400 to-violet-600 font-bold text-white shadow-lg shadow-indigo-500/30">
            J
          </div>
          <div>
            <div className="text-sm font-semibold leading-tight text-white">JARVIS</div>
            <div className="text-[10px] uppercase tracking-widest text-zinc-500">Control Center</div>
          </div>
        </div>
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
                {n.label}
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
          <div className="flex items-center gap-2 md:hidden">
            <div className="grid h-7 w-7 place-items-center rounded-lg bg-gradient-to-br from-indigo-400 to-violet-600 text-xs font-bold text-white">
              J
            </div>
            <span className="font-semibold text-white">JARVIS</span>
          </div>
          <div className="hidden md:block" />
          <SystemBadge sys={sys} compact />
        </header>

        <main className="flex-1 px-4 py-6 pb-24 md:px-8 md:pb-10">{children}</main>
      </div>

      {/* Mobile bottom tabs */}
      <nav className="safe-bottom fixed inset-x-0 bottom-0 z-30 flex items-stretch justify-around border-t border-white/10 bg-[#0b0f17]/90 backdrop-blur md:hidden">
        {NAV.filter((n) => n.href !== "/settings").map((n) => {
          const active = isActive(pathname, n.href);
          return (
            <Link
              key={n.href}
              href={n.href}
              className={cn(
                "flex flex-1 flex-col items-center gap-0.5 py-2.5 text-[10px]",
                active ? "text-indigo-300" : "text-zinc-500",
              )}
            >
              <n.icon size={20} />
              {n.label.split(" ")[0]}
            </Link>
          );
        })}
      </nav>
    </div>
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
  const ok = sys.claudeOk;
  return (
    <div className={cn("flex items-center gap-3 text-xs text-zinc-400", compact ? "" : "flex-col items-start gap-2")}>
      <span className="flex items-center gap-1.5">
        <span className={cn("h-2 w-2 rounded-full", ok ? "bg-emerald-400" : "bg-red-400")} />
        {ok ? "Claude Code ready" : "Claude offline"}
      </span>
      <span className="flex items-center gap-1.5">
        <Cpu size={13} /> {sys.runningJobs} running · {sys.queuedJobs} queued
      </span>
      <span className="text-zinc-500">{memGb} GB free</span>
    </div>
  );
}
