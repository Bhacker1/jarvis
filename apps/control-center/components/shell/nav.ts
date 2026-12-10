import {
  Sparkles,
  Inbox,
  Activity,
  Workflow,
  Plug,
  Brain,
  TerminalSquare,
  ListChecks,
  Briefcase,
  HeartPulse,
  GraduationCap,
  Settings,
  type LucideIcon,
} from "lucide-react";

export type NavItem = {
  href: string;
  label: string;
  /** Short label for the mobile tab bar (≤ 8 chars). */
  short?: string;
  icon: LucideIcon;
  /** Extra path prefixes that count as this section. */
  also?: string[];
};

/** The everyday five. Chat is home: it is the thing you talk to. */
export const PRIMARY_NAV: NavItem[] = [
  { href: "/", label: "Chat", icon: Sparkles, also: ["/jarvis"] },
  { href: "/inbox", label: "Inbox", icon: Inbox },
  { href: "/activity", label: "Activity", icon: Activity, also: ["/pulse"] },
  { href: "/protocols", label: "Automations", short: "Automate", icon: Workflow },
  { href: "/memory", label: "Memory", icon: Brain },
];

/** Workspace modules: used now and then. */
export const MORE_NAV: NavItem[] = [
  { href: "/code", label: "Code", icon: TerminalSquare },
  { href: "/tasks", label: "Tasks", icon: ListChecks },
  { href: "/business", label: "Business", icon: Briefcase },
  { href: "/health", label: "Health", icon: HeartPulse },
  { href: "/school", label: "School", icon: GraduationCap },
];

/** One door to everything configurable: connections, app settings and the agent. */
export const SETTINGS_NAV: NavItem = { href: "/settings", label: "Settings", icon: Settings, also: ["/connectors"] };

/** Mobile: four bottom tabs + More (which holds the rest). */
export const MOBILE_TABS = ["/", "/inbox", "/activity", "/protocols"];

/** Every navigable page (command bar). */
export const ALL_PAGES: NavItem[] = [...PRIMARY_NAV, ...MORE_NAV, { href: "/connectors", label: "Connections", icon: Plug }, SETTINGS_NAV];

export function isActive(pathname: string, item: Pick<NavItem, "href" | "also">): boolean {
  const norm = pathname.replace(/\/+$/, "") || "/";
  const match = (h: string) => (h === "/" ? norm === "/" : norm === h || norm.startsWith(h + "/"));
  return match(item.href) || (item.also ?? []).some(match);
}
