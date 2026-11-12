import {
  MessageSquare,
  Bot,
  Activity,
  Workflow,
  Plug,
  Brain,
  TerminalSquare,
  ListChecks,
  Briefcase,
  HeartPulse,
  Settings,
  type LucideIcon,
} from "lucide-react";

export type NavItem = {
  href: string;
  /** Label (rendered uppercase mono). */
  label: string;
  /** Short label for the 5-up mobile tab bar (≤ 8 chars). */
  short?: string;
  icon: LucideIcon;
  /** Extra path prefixes that count as this section. */
  also?: string[];
};

export const PRIMARY_NAV: NavItem[] = [
  { href: "/", label: "Messages", icon: MessageSquare },
  { href: "/jarvis", label: "Agent", icon: Bot },
  { href: "/activity", label: "Activity", icon: Activity, also: ["/pulse"] },
  { href: "/protocols", label: "Automations", short: "Automate", icon: Workflow },
  { href: "/connectors", label: "System", icon: Plug, also: ["/settings"] },
  { href: "/memory", label: "Memory", icon: Brain },
];

export const MORE_NAV: NavItem[] = [
  { href: "/code", label: "Code", icon: TerminalSquare },
  { href: "/tasks", label: "Tasks", icon: ListChecks },
  { href: "/business", label: "Business", icon: Briefcase },
  { href: "/health", label: "Health", icon: HeartPulse },
  { href: "/settings", label: "Settings", icon: Settings },
];

/** Mobile: four bottom tabs + More (which holds the rest). */
export const MOBILE_TABS = ["/", "/jarvis", "/activity", "/protocols"];

/** Every navigable page (command bar). */
export const ALL_PAGES: NavItem[] = [...PRIMARY_NAV, ...MORE_NAV];

export function isActive(pathname: string, item: Pick<NavItem, "href" | "also">): boolean {
  const norm = pathname.replace(/\/+$/, "") || "/";
  const match = (h: string) => (h === "/" ? norm === "/" : norm === h || norm.startsWith(h + "/"));
  return match(item.href) || (item.also ?? []).some(match);
}
