"use client";
// Navigation. Desktop: a floating glass sidebar with every destination spelled out.
// Phones: four bottom tabs + More.
import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { MoreHorizontal, PanelRight, Search, X } from "lucide-react";
import { cn, Kbd, Orb, useFocusTrap, type OrbPhase } from "../primitives";
import { PRIMARY_NAV, MORE_NAV, SETTINGS_NAV, MOBILE_TABS, isActive, type NavItem } from "./nav";

const ICON = { size: 17, strokeWidth: 1.75, "aria-hidden": true } as const;

function CountBadge({ n, className }: { n: number; className?: string }) {
  if (n <= 0) return null;
  return (
    <span
      aria-hidden
      className={cn(
        "num grid h-[18px] min-w-[18px] place-items-center rounded-full bg-signal px-1 text-[11px] font-semibold leading-none text-on-signal",
        "shadow-[0_0_10px_rgb(255_138_61/0.6)]",
        className,
      )}
    >
      {n > 99 ? "99" : n}
    </span>
  );
}

function itemLabel(n: NavItem, pending: number) {
  return n.href === "/" && pending > 0 ? `${n.label}, ${pending} pending approval${pending === 1 ? "" : "s"}` : n.label;
}

function SideLink({ n, pathname, pending }: { n: NavItem; pathname: string; pending: number }) {
  const active = isActive(pathname, n);
  return (
    <li>
      <Link
        href={n.href}
        aria-label={itemLabel(n, pending)}
        aria-current={active ? "page" : undefined}
        className={cn(
          "flex h-9 items-center gap-3 rounded-[10px] px-3 text-[13px] font-medium transition-state",
          active ? "bg-bg-2 text-fg shadow-[inset_0_1px_0_rgb(255_255_255/0.08)]" : "text-fg-2 hover:bg-bg-1 hover:text-fg",
        )}
      >
        <n.icon {...ICON} className={cn("shrink-0", active ? "text-signal" : "text-fg-3")} />
        <span className="min-w-0 flex-1 truncate">{n.label}</span>
        {n.href === "/" && <CountBadge n={pending} />}
      </Link>
    </li>
  );
}

/** Desktop sidebar (md+): brand + status, search, three short groups, usage. */
export function Sidebar({
  pathname,
  pending,
  phase,
  status,
  chip,
  usage,
  onCommand,
  traceOpen,
  onToggleTrace,
}: {
  pathname: string;
  pending: number;
  phase: OrbPhase;
  /** The status line under the name (AgentState). */
  status: ReactNode;
  /** Mode indicator under the brand (the school chip); renders nothing when it has nothing to say. */
  chip?: ReactNode;
  /** The model + allowance card at the foot. */
  usage: ReactNode;
  onCommand: () => void;
  traceOpen: boolean;
  onToggleTrace: () => void;
}) {
  return (
    <nav aria-label="Primary" className="sticky top-0 z-30 hidden h-dvh w-[var(--nav-w)] shrink-0 p-3 pr-0 md:block">
      <div className="glass flex h-full flex-col rounded-[22px] p-3">
        <div className="flex items-center gap-3 px-1.5 pb-4 pt-1.5">
          <Link href="/" aria-label="JARVIS home" className="grid shrink-0 place-items-center rounded-full">
            <Orb phase={phase} size={30} />
          </Link>
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-semibold tracking-[0.16em] text-fg">JARVIS</div>
            <div className="mt-1.5">{status}</div>
          </div>
        </div>

        {chip}

        <button
          type="button"
          onClick={onCommand}
          aria-label="Search and commands"
          aria-keyshortcuts="Meta+K Control+K"
          className="well mb-3 flex h-9 w-full items-center gap-2.5 rounded-[10px] px-3 text-left text-[13px] text-fg-3 transition-state hover:border-rule-strong hover:text-fg-2"
        >
          <Search {...ICON} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">Search</span>
          <span className="flex shrink-0 items-center gap-1" aria-hidden>
            <Kbd>⌘</Kbd>
            <Kbd>K</Kbd>
          </span>
        </button>

        <div className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <ul className="flex flex-col gap-0.5">
            {PRIMARY_NAV.map((n) => (
              <SideLink key={n.href} n={n} pathname={pathname} pending={pending} />
            ))}
          </ul>
          <div className="px-3 pb-1.5 pt-5 text-[11px] font-medium text-fg-3">Workspace</div>
          <ul className="flex flex-col gap-0.5">
            {MORE_NAV.map((n) => (
              <SideLink key={n.href} n={n} pathname={pathname} pending={0} />
            ))}
          </ul>
        </div>

        <div className="mt-3 flex flex-col gap-0.5 border-t border-rule pt-3">
          {usage}
          <ul className="mt-1 flex flex-col gap-0.5">
            <SideLink n={SETTINGS_NAV} pathname={pathname} pending={0} />
            <li>
              <button
                type="button"
                onClick={onToggleTrace}
                aria-pressed={traceOpen}
                title="A live log of every tool JARVIS runs"
                className={cn(
                  "flex h-9 w-full items-center gap-3 rounded-[10px] px-3 text-left text-[13px] font-medium transition-state",
                  traceOpen ? "bg-bg-2 text-fg" : "text-fg-2 hover:bg-bg-1 hover:text-fg",
                )}
              >
                <PanelRight {...ICON} className={cn("shrink-0", traceOpen ? "text-signal" : "text-fg-3")} />
                <span className="min-w-0 flex-1 truncate">Live trace</span>
              </button>
            </li>
          </ul>
        </div>
      </div>
    </nav>
  );
}

/** Mobile bottom bar (< md): four tabs + More sheet. */
export function MobileTabs({ pathname, pending, onToggleTrace }: { pathname: string; pending: number; onToggleTrace: () => void }) {
  const [open, setOpen] = useState(false);
  const sheet = useRef<HTMLDivElement>(null);
  useFocusTrap(sheet, open, () => setOpen(false));
  useEffect(() => setOpen(false), [pathname]);

  const tabs = MOBILE_TABS.map((h) => PRIMARY_NAV.find((n) => n.href === h)!).filter(Boolean);
  const rest = [...PRIMARY_NAV.filter((n) => !MOBILE_TABS.includes(n.href)), ...MORE_NAV, SETTINGS_NAV];
  const restActive = rest.some((n) => isActive(pathname, n));
  const tabCls = (active: boolean) =>
    cn("relative flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 transition-state", active ? "text-fg" : "text-fg-3");

  return (
    <>
      <nav
        aria-label="Primary"
        className="safe-bottom fixed inset-x-0 bottom-0 z-30 flex border-t border-rule bg-[rgb(13_14_19/0.82)] backdrop-blur-xl backdrop-saturate-150 md:hidden"
      >
        {tabs.map((n) => {
          const active = isActive(pathname, n);
          return (
            <Link key={n.href} href={n.href} aria-label={itemLabel(n, pending)} aria-current={active ? "page" : undefined} className={tabCls(active)}>
              <span className="relative">
                <n.icon {...ICON} size={20} className={active ? "text-signal" : undefined} />
                {n.href === "/" && <CountBadge n={pending} className="absolute -right-4 -top-2" />}
              </span>
              <span className="max-w-full truncate px-1 text-[11px] font-medium">{n.short ?? n.label}</span>
            </Link>
          );
        })}
        <button type="button" onClick={() => setOpen(true)} aria-label="More sections" aria-expanded={open} className={tabCls(restActive)}>
          <MoreHorizontal {...ICON} size={20} className={restActive ? "text-signal" : undefined} />
          <span className="text-[11px] font-medium">More</span>
        </button>
      </nav>

      {open && (
        <>
          <div aria-hidden className="enter-fade fixed inset-0 z-40 bg-black/55 backdrop-blur-[2px] md:hidden" onClick={() => setOpen(false)} />
          <div
            ref={sheet}
            role="dialog"
            aria-modal="true"
            aria-label="More sections"
            className="glass-solid safe-bottom enter-pop fixed inset-x-0 bottom-0 z-50 rounded-t-3xl md:hidden"
          >
            <div className="flex h-12 items-center justify-between pl-5 pr-2">
              <span className="text-[13px] font-semibold text-fg">More</span>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close"
                className="grid h-10 w-10 place-items-center rounded-full text-fg-2 hover:bg-bg-2 hover:text-fg"
              >
                <X {...ICON} />
              </button>
            </div>
            <ul className="px-2 pb-3">
              {rest.map((n) => {
                const active = isActive(pathname, n);
                return (
                  <li key={n.href}>
                    <Link
                      href={n.href}
                      aria-current={active ? "page" : undefined}
                      className={cn("flex h-12 items-center gap-3 rounded-xl px-3 text-[15px] text-fg-2", active && "bg-bg-2 text-fg")}
                    >
                      <n.icon {...ICON} size={20} className={active ? "text-signal" : "text-fg-3"} />
                      <span>{n.label}</span>
                    </Link>
                  </li>
                );
              })}
              <li>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onToggleTrace();
                  }}
                  className="flex h-12 w-full items-center gap-3 rounded-xl px-3 text-left text-[15px] text-fg-2"
                >
                  <PanelRight {...ICON} size={20} className="text-fg-3" />
                  <span>Live trace</span>
                </button>
              </li>
            </ul>
          </div>
        </>
      )}
    </>
  );
}
