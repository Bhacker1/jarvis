"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { MoreHorizontal, X } from "lucide-react";
import { cn, useFocusTrap } from "../primitives";
import { PRIMARY_NAV, MORE_NAV, MOBILE_TABS, isActive, type NavItem } from "./nav";

const ICON = { size: 16, strokeWidth: 1.5, "aria-hidden": true } as const;

function CountBadge({ n, className }: { n: number; className?: string }) {
  if (n <= 0) return null;
  return (
    <span
      aria-hidden
      className={cn(
        "mono grid h-4 min-w-4 place-items-center bg-signal px-0.5 text-[11px] font-semibold leading-none text-on-signal",
        className,
      )}
    >
      {n > 99 ? "99" : n}
    </span>
  );
}

function itemLabel(n: NavItem, pending: number) {
  return n.href === "/jarvis" && pending > 0 ? `${n.label}, ${pending} pending approval${pending === 1 ? "" : "s"}` : n.label;
}

/** Desktop 56px icon rail (md+). Selected = 2px signal bar on the left. */
export function NavRail({ pathname, pending }: { pathname: string; pending: number }) {
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const moreActive = MORE_NAV.some((n) => isActive(pathname, n));

  useEffect(() => setMoreOpen(false), [pathname]);
  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) setMoreOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setMoreOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [moreOpen]);

  return (
    <nav
      aria-label="Primary"
      className="safe-top sticky top-0 z-30 hidden h-dvh w-14 shrink-0 flex-col border-r border-rule bg-bg md:flex"
    >
      <Link
        href="/"
        aria-label="JARVIS home"
        className="mono grid h-10 shrink-0 place-items-center border-b border-rule text-[13px] font-semibold text-fg"
      >
        J/2
      </Link>
      <ul className="flex flex-col">
        {PRIMARY_NAV.map((n) => {
          const active = isActive(pathname, n);
          return (
            <li key={n.href}>
              <Link
                href={n.href}
                aria-label={itemLabel(n, pending)}
                aria-current={active ? "page" : undefined}
                title={n.label}
                className={cn(
                  "relative grid h-12 place-items-center transition-state",
                  active ? "bg-bg-1 text-fg" : "text-fg-3 hover:bg-bg-1 hover:text-fg",
                )}
              >
                {active && <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-signal" />}
                <n.icon {...ICON} />
                {n.href === "/jarvis" && <CountBadge n={pending} className="absolute right-1.5 top-1.5" />}
              </Link>
            </li>
          );
        })}
      </ul>
      <div ref={moreRef} className="relative border-t border-rule">
        <button
          type="button"
          aria-label="More sections"
          aria-expanded={moreOpen}
          aria-controls="navrail-more"
          title="More"
          onClick={() => setMoreOpen((v) => !v)}
          className={cn(
            "relative grid h-12 w-full place-items-center transition-state",
            moreActive || moreOpen ? "bg-bg-1 text-fg" : "text-fg-3 hover:bg-bg-1 hover:text-fg",
          )}
        >
          {moreActive && <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-signal" />}
          <MoreHorizontal {...ICON} />
        </button>
        {moreOpen && (
          <ul
            id="navrail-more"
            className="absolute left-full top-0 z-40 ml-px w-48 border border-rule-strong bg-bg"
          >
            <li className="label border-b border-rule px-3 py-2 text-fg-3">More</li>
            {MORE_NAV.map((n) => {
              const active = isActive(pathname, n);
              return (
                <li key={n.href}>
                  <Link
                    href={n.href}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "relative flex h-10 items-center gap-3 border-b border-rule px-3 text-[13px] transition-state last:border-b-0",
                      active ? "bg-bg-1 text-fg" : "text-fg-2 hover:bg-bg-1 hover:text-fg",
                    )}
                  >
                    {active && <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-signal" />}
                    <n.icon {...ICON} />
                    <span className="label">{n.label}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </nav>
  );
}

/** Mobile bottom bar (< md): four tabs + More sheet. */
export function MobileTabs({ pathname, pending }: { pathname: string; pending: number }) {
  const [open, setOpen] = useState(false);
  const sheet = useRef<HTMLDivElement>(null);
  useFocusTrap(sheet, open, () => setOpen(false));
  useEffect(() => setOpen(false), [pathname]);

  const tabs = MOBILE_TABS.map((h) => PRIMARY_NAV.find((n) => n.href === h)!).filter(Boolean);
  const rest = [...PRIMARY_NAV.filter((n) => !MOBILE_TABS.includes(n.href)), ...MORE_NAV];
  const restActive = rest.some((n) => isActive(pathname, n));

  return (
    <>
      <nav
        aria-label="Primary"
        className="safe-bottom fixed inset-x-0 bottom-0 z-30 flex border-t border-rule bg-bg md:hidden"
      >
        {tabs.map((n) => {
          const active = isActive(pathname, n);
          return (
            <Link
              key={n.href}
              href={n.href}
              aria-label={itemLabel(n, pending)}
              aria-current={active ? "page" : undefined}
              className={cn(
                "relative flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1",
                active ? "text-fg" : "text-fg-3",
              )}
            >
              {active && <span aria-hidden className="absolute inset-x-3 top-0 h-0.5 bg-signal" />}
              <span className="relative">
                <n.icon {...ICON} />
                {n.href === "/jarvis" && <CountBadge n={pending} className="absolute -right-4 -top-2" />}
              </span>
              <span className="label max-w-full truncate px-1">{n.short ?? n.label}</span>
            </Link>
          );
        })}
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="More sections"
          aria-expanded={open}
          className={cn(
            "relative flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1",
            restActive ? "text-fg" : "text-fg-3",
          )}
        >
          {restActive && <span aria-hidden className="absolute inset-x-3 top-0 h-0.5 bg-signal" />}
          <MoreHorizontal {...ICON} />
          <span className="label">More</span>
        </button>
      </nav>

      {open && (
        <>
          <div aria-hidden className="enter-fade fixed inset-0 z-40 bg-black/70 md:hidden" onClick={() => setOpen(false)} />
          <div
            ref={sheet}
            role="dialog"
            aria-modal="true"
            aria-label="More sections"
            className="safe-bottom enter-fade fixed inset-x-0 bottom-0 z-50 border-t border-rule-strong bg-bg md:hidden"
          >
            <div className="flex h-10 items-center justify-between border-b border-rule pl-4 pr-1">
              <span className="label text-fg-3">More</span>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close"
                className="grid h-8 w-8 place-items-center text-fg-2 hover:bg-bg-1 hover:text-fg"
              >
                <X {...ICON} />
              </button>
            </div>
            <ul>
              {rest.map((n) => {
                const active = isActive(pathname, n);
                return (
                  <li key={n.href}>
                    <Link
                      href={n.href}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "relative flex h-12 items-center gap-3 border-b border-rule px-4 text-fg-2",
                        active && "bg-bg-1 text-fg",
                      )}
                    >
                      {active && <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-signal" />}
                      <n.icon {...ICON} />
                      <span className="label">{n.label}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        </>
      )}
    </>
  );
}
