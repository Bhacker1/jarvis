"use client";
// SYSTEM section chrome shared by /connectors and /settings. Static export: each
// route renders the same tab bar. CONNECTORS = /connectors/, SETTINGS = /settings/,
// AGENT = /settings/#agent (Mk2Settings). Not a route itself (no page.tsx here).
import { useEffect, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Tabs, cn, type TabOption } from "@/components/primitives";

export type SystemTab = "connectors" | "settings" | "agent";

export const SYSTEM_TAB_HREF: Record<SystemTab, string> = {
  connectors: "/connectors/",
  settings: "/settings/",
  agent: "/settings/#agent",
};

const SUBTITLE: Record<SystemTab, string> = {
  connectors: "Everything JARVIS can reach: tools, channels, MCP servers and the Macs lending theirs.",
  settings: "Jobs, Google, notifications and remote access.",
  agent: "Provider, persona, voice, presence, pulse, calls, shell allowlist and approvals.",
};

const OPTIONS: TabOption<SystemTab>[] = [
  { value: "settings", label: "General" },
  { value: "connectors", label: "Connections" },
  { value: "agent", label: "Agent" },
];

/** sessionStorage key: the tab the user picked on another route (focus + AGENT hand-off). */
export const SYSTEM_PENDING_TAB = "jarvis.system.pendingTab";

/** Title + CONNECTORS · SETTINGS · AGENT tab bar. `onLocalChange` returns true when
 *  the current route can show the tab itself; otherwise we navigate. */
export function SystemHeader({
  tab,
  onLocalChange,
  action,
}: {
  tab: SystemTab;
  onLocalChange?: (t: SystemTab) => boolean;
  action?: ReactNode;
}) {
  const router = useRouter();

  // After a cross-route tab switch, put keyboard focus back on the chosen tab.
  useEffect(() => {
    try {
      if (sessionStorage.getItem(SYSTEM_PENDING_TAB) === tab) {
        sessionStorage.removeItem(SYSTEM_PENDING_TAB);
        document.getElementById(`system-tab-${tab}`)?.focus();
      }
    } catch {
      /* storage unavailable */
    }
  }, [tab]);

  const select = (t: SystemTab) => {
    if (t === tab) return;
    if (onLocalChange?.(t)) return;
    try {
      sessionStorage.setItem(SYSTEM_PENDING_TAB, t);
    } catch {
      /* storage unavailable */
    }
    router.push(SYSTEM_TAB_HREF[t]);
  };

  return (
    <header className="mb-6 min-w-0">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-x-4 gap-y-2 pb-4">
        <div className="min-w-0">
          <h1 className="text-[26px] font-semibold leading-[1.2] tracking-tight text-fg">Settings</h1>
          <p className="mt-1 text-[13px] text-fg-2">{SUBTITLE[tab]}</p>
        </div>
        {action && <div className="flex min-w-0 max-w-full items-center gap-2">{action}</div>}
      </div>
      <Tabs<SystemTab> idPrefix="system" ariaLabel="Settings sections" value={tab} onChange={select} options={OPTIONS} />
    </header>
  );
}

/** role=tabpanel wrapper matching SystemHeader's tab ids. */
export function SystemPanel({
  tab,
  hidden,
  className,
  children,
}: {
  tab: SystemTab;
  hidden?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div role="tabpanel" id={`system-panel-${tab}`} aria-labelledby={`system-tab-${tab}`} hidden={hidden} className={cn("min-w-0", className)}>
      {children}
    </div>
  );
}

/** One-line test/operation outcome: [OK] in fg-2, or fg text in a signal-outlined row labelled [FAILED]. */
export function ResultLine({ ok, children, className }: { ok: boolean; children: ReactNode; className?: string }) {
  return (
    <div
      role="status"
      className={cn("flex min-w-0 items-start gap-2 text-[13px]", ok ? "text-fg-2" : "rounded-xl border border-danger/35 bg-danger/10 px-3 py-2 text-fg", className)}
    >
      <span className={cn("label shrink-0", ok ? "text-ok" : "text-danger")}>{ok ? "Done" : "Failed"}</span>
      <div className="min-w-0 flex-1 break-words">{children}</div>
    </div>
  );
}

/** Mono name chip (tool names etc.): 1px rule, no fill. */
export function Chip({ children, title, strong }: { children: ReactNode; title?: string; strong?: boolean }) {
  return (
    <span title={title} className={cn("mono inline-block max-w-full truncate rounded-md border border-rule bg-bg-1 px-1.5 py-px text-[11px]", strong ? "text-fg" : "text-fg-2")}>
      {children}
    </span>
  );
}
