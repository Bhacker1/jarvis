"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowRight,
  TerminalSquare,
  Sparkles,
  Briefcase,
  HeartPulse,
  ListChecks,
  Plus,
  Send,
  ShieldAlert,
  Activity,
  Plug,
  Workflow,
  Brain,
  Settings as SettingsIcon,
} from "lucide-react";
import type { Job, Task, Briefing, SystemInfo, Approval, Pulse, Protocol } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useGlobal, unwrapApproval } from "@/lib/ws";
import { Card, PageTitle, StatusPill, Empty, Badge, Input, Button, cn } from "@/components/ui";
import { Pill, SectionTitle } from "@/components/mk2";
import { ApprovalCard } from "@/components/ApprovalCard";
import { timeAgo } from "@/lib/format";
import { applyProtocolStatus } from "@/lib/protocols";

function greeting() {
  const h = new Date().getHours();
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

function pulseKind(d: string): { label: string; tone: "indigo" | "zinc" | "emerald" | "red" } {
  const s = d.toLowerCase();
  if (s.includes("error")) return { label: "Error", tone: "red" };
  if (s.includes("notify") || s.includes("notified")) return { label: "Notified", tone: "indigo" };
  if (s.includes("quiet")) return { label: "Quiet", tone: "zinc" };
  return { label: "Acted", tone: "emerald" };
}

export default function Dashboard() {
  const router = useRouter();
  const [jobs, setJobs] = useState<Job[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [briefing, setBriefing] = useState<Briefing | null>(null);
  const [sys, setSys] = useState<SystemInfo | null>(null);
  const [approvals, setApprovals] = useState<Approval[] | null>(null);
  const [pulses, setPulses] = useState<Pulse[] | null>(null);
  const [protocols, setProtocols] = useState<Protocol[] | null>(null);
  const [ask, setAsk] = useState("");

  const refresh = useCallback(() => {
    api.jobs().then(setJobs).catch(() => {});
    api.tasks().then(setTasks).catch(() => {});
    api.briefing().then(setBriefing).catch(() => {});
    api.system().then(setSys).catch(() => {});
  }, []);
  const refreshMk2 = useCallback(() => {
    api
      .approvals()
      .then((r) => setApprovals(r.pending))
      .catch(() => setApprovals((p) => p ?? []));
    api
      .pulseFeed(5)
      .then((f) => setPulses(f.pulses.slice(0, 3)))
      .catch(() => setPulses((p) => p ?? []));
    api
      .protocols()
      .then(setProtocols)
      .catch(() => setProtocols((p) => p ?? []));
  }, []);

  useEffect(() => {
    refresh();
    refreshMk2();
  }, [refresh, refreshMk2]);

  useGlobal((e) => {
    if (e.kind === "approval") {
      // Daemon broadcasts `{ approval }` (agent/index.ts); tolerate a bare Approval too.
      const a = unwrapApproval(e.data);
      if (a) {
        setApprovals((prev) => {
          const list = prev ?? [];
          if (a.status !== "pending") return list.filter((x) => x.id !== a.id);
          return list.some((x) => x.id === a.id) ? list.map((x) => (x.id === a.id ? a : x)) : [a, ...list];
        });
        api.system().then(setSys).catch(() => {});
        return;
      }
      // Unrecognised payload shape: refetch pending approvals rather than silently dropping it.
      refreshMk2();
      return;
    }
    if (e.kind === "pulse") {
      const p = e.data as Pulse | undefined;
      if (p?.id) {
        setPulses((prev) => [p, ...(prev ?? []).filter((x) => x.id !== p.id)].slice(0, 3));
        return;
      }
    }
    if (e.kind === "protocol_status") {
      const next = applyProtocolStatus(protocols, e.data);
      if (next) setProtocols(next);
      else api.protocols().then(setProtocols).catch(() => {});
      return;
    }
    if (e.kind === "protocol_run" || e.kind === "protocol_debrief") {
      api.protocols().then(setProtocols).catch(() => {});
      return;
    }
    // Mark I kinds only. Anything else (event, notification, connector_status,
    // channel_pairing…) must not refetch the briefing: that hits Google Calendar.
    if (e.kind === "job_created" || e.kind === "job_status") {
      api.jobs().then(setJobs).catch(() => {});
      api.tasks().then(setTasks).catch(() => {});
      api.system().then(setSys).catch(() => {});
      return;
    }
    if (e.kind === "memory_warning") api.system().then(setSys).catch(() => {});
  });

  const active = jobs.filter((j) => ["running", "queued", "needs_input"].includes(j.status));
  const recent = jobs.slice(0, 6);
  const todo = tasks.filter((t) => t.status !== "done");
  const provider = sys?.provider;
  const activeProtocols = (protocols ?? []).filter((p) => p.status === "active");
  const draftProtocols = (protocols ?? []).filter((p) => p.status === "draft");

  function submitAsk(e: React.FormEvent) {
    e.preventDefault();
    const t = ask.trim();
    if (!t) return;
    router.push(`/jarvis/?q=${encodeURIComponent(t)}`);
  }

  return (
    <div className="mx-auto max-w-5xl">
      <PageTitle title={`${greeting()}.`} subtitle="JARVIS is standing by. Here is the state of things." />

      {/* Quick ask + provider */}
      <Card className="mb-6 border-indigo-400/20 bg-indigo-500/5 p-4 md:p-5">
        <div className="flex flex-col gap-3 md:flex-row md:items-center">
          <div className="flex items-center gap-3 md:w-64 md:shrink-0">
            <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-indigo-400 to-violet-600 text-white shadow-lg shadow-indigo-500/20">
              <Sparkles size={18} />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-white">JARVIS</div>
              <div className="flex items-center gap-1.5 text-xs text-zinc-400">
                <span className={cn("h-2 w-2 rounded-full", provider?.ready ? "bg-emerald-400" : provider ? "bg-red-400" : "bg-zinc-600")} />
                {provider ? (provider.ready ? `${provider.label}${provider.model ? ` · ${provider.model.replace(/^claude-/, "")}` : ""}` : "no provider") : sys ? "Mark I only" : "connecting…"}
              </div>
            </div>
          </div>
          <form onSubmit={submitAsk} className="flex flex-1 items-center gap-2">
            <Input value={ask} onChange={(e) => setAsk(e.target.value)} placeholder={provider?.ready ? "Ask JARVIS anything…" : "Set up a provider to start talking…"} aria-label="Quick ask" />
            <Button type="submit" disabled={!ask.trim()} title="Open in JARVIS">
              <Send size={16} />
            </Button>
          </form>
        </div>
        {provider && !provider.ready && (
          <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-amber-400/20 bg-amber-500/10 px-3 py-2 text-xs text-amber-100">
            <span className="flex-1">{provider.detail ?? "Add an Anthropic API key or sign in to the Claude CLI."}</span>
            <Link href="/settings" className="flex items-center gap-1 rounded-lg bg-amber-400/20 px-2 py-1 font-medium hover:bg-amber-400/30">
              <SettingsIcon size={12} /> Settings
            </Link>
          </div>
        )}
      </Card>

      {briefing && (
        <Card className="mb-6 p-4">
          <p className="text-sm text-zinc-200">{briefing.summary}</p>
          {briefing.events.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {briefing.events.slice(0, 4).map((e) => (
                <Badge key={e.id}>{e.summary}</Badge>
              ))}
            </div>
          )}
        </Card>
      )}

      {/* Mark II stat row */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatLink href="/jarvis" icon={ShieldAlert} label="Pending approvals" value={approvals?.length ?? sys?.pendingApprovals ?? 0} accent={(approvals?.length ?? 0) > 0 ? "text-amber-300" : "text-zinc-300"} />
        <StatLink href="/connectors" icon={Plug} label="Connectors ready" value={sys?.connectorsTotal != null ? `${sys.connectorsReady ?? 0}/${sys.connectorsTotal}` : "—"} accent="text-indigo-300" />
        <StatLink href="/protocols" icon={Workflow} label="Active protocols" value={protocols ? activeProtocols.length : "—"} accent="text-emerald-300" sub={draftProtocols.length ? `${draftProtocols.length} draft${draftProtocols.length === 1 ? "" : "s"} awaiting review` : undefined} />
        <StatLink href="/tasks" icon={ListChecks} label="Open tasks" value={todo.length} accent="text-sky-300" />
      </div>

      {/* Approvals + pulses */}
      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <div>
          <SectionTitle
            action={
              <Link href="/jarvis" className="text-xs text-indigo-300 hover:text-indigo-200">
                Open JARVIS →
              </Link>
            }
          >
            Needs your decision
          </SectionTitle>
          {approvals === null ? (
            <div className="h-20 animate-pulse rounded-2xl bg-white/5" />
          ) : approvals.length === 0 ? (
            <Empty>Nothing waiting on you.</Empty>
          ) : (
            <div className="flex flex-col gap-2">
              {approvals.slice(0, 3).map((a) => (
                <ApprovalCard key={a.id} approval={a} compact onResolved={(r) => setApprovals((prev) => (prev ?? []).filter((x) => x.id !== r.id))} />
              ))}
              {approvals.length > 3 && (
                <Link href="/jarvis" className="text-center text-xs text-indigo-300 hover:text-indigo-200">
                  +{approvals.length - 3} more
                </Link>
              )}
            </div>
          )}
        </div>
        <div>
          <SectionTitle
            action={
              <Link href="/pulse" className="text-xs text-indigo-300 hover:text-indigo-200">
                All pulses →
              </Link>
            }
          >
            Latest pulses
          </SectionTitle>
          {pulses === null ? (
            <div className="h-20 animate-pulse rounded-2xl bg-white/5" />
          ) : pulses.length === 0 ? (
            <Empty>No pulses yet. JARVIS will start checking in once a provider is ready.</Empty>
          ) : (
            <div className="flex flex-col gap-2">
              {pulses.map((p) => {
                const k = pulseKind(p.decision);
                return (
                  <Link key={p.id} href="/pulse">
                    <Card className="flex items-start gap-3 p-3.5 transition hover:border-white/20">
                      <Activity size={15} className={cn("mt-0.5 shrink-0", k.tone === "zinc" ? "text-zinc-500" : "text-indigo-300")} />
                      <div className="min-w-0 flex-1">
                        <div className={cn("line-clamp-2 text-sm", k.tone === "zinc" ? "text-zinc-400" : "text-zinc-100")}>{p.text || (k.tone === "zinc" ? "Stayed quiet." : p.decision)}</div>
                        <div className="mt-1 flex items-center gap-2 text-[11px] text-zinc-500">
                          <Pill tone={k.tone}>{k.label}</Pill>
                          <span>{timeAgo(p.createdAt)}</span>
                          {p.channel && <span>· {p.channel}</span>}
                        </div>
                      </div>
                    </Card>
                  </Link>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Mark I: jobs + modules */}
      <div className="mt-6 grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Active jobs" value={active.length} accent="text-blue-300" />
        <Stat label="Total jobs" value={jobs.length} accent="text-indigo-300" />
        <Stat label="Succeeded" value={jobs.filter((j) => j.status === "succeeded").length} accent="text-emerald-300" />
        <Stat label="Free memory" value={sys ? `${(sys.freeMemBytes / 1e9).toFixed(1)} GB` : "—"} accent="text-zinc-300" />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-400">Active & recent jobs</h2>
            <Link href="/code" className="flex items-center gap-1 text-xs text-indigo-300 hover:text-indigo-200">
              <Plus size={14} /> New job
            </Link>
          </div>
          {recent.length === 0 ? (
            <Empty>
              No Claude Code jobs yet.{" "}
              <Link href="/code" className="text-indigo-300 hover:underline">
                Launch one →
              </Link>
            </Empty>
          ) : (
            <div className="flex flex-col gap-2">
              {recent.map((j) => (
                <Link key={j.id} href={`/code/detail/?id=${j.id}`}>
                  <Card className="flex items-center justify-between gap-3 p-4 transition hover:border-white/20">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-zinc-100">{j.title}</div>
                      <div className="mt-0.5 flex items-center gap-2 text-xs text-zinc-500">
                        <Badge>{j.projectName ?? "project"}</Badge>
                        <span>{timeAgo(j.createdAt)}</span>
                        {j.numTurns ? <span>· {j.numTurns} turns</span> : null}
                      </div>
                    </div>
                    <StatusPill status={j.status} />
                  </Card>
                </Link>
              ))}
            </div>
          )}
        </div>

        <div>
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-zinc-400">Modules</h2>
          <div className="flex flex-col gap-2">
            <ModuleLink href="/jarvis" icon={Sparkles} title="JARVIS" desc="Talk, approve, delegate" />
            <ModuleLink href="/memory" icon={Brain} title="Memory" desc="What JARVIS knows" />
            <ModuleLink href="/code" icon={TerminalSquare} title="Claude Code" desc="Run agents on your repos" />
            <ModuleLink href="/business" icon={Briefcase} title="Business" desc="CRM & outreach" />
            <ModuleLink href="/health" icon={HeartPulse} title="Health" desc="Sleep & recovery" />
            <ModuleLink href="/tasks" icon={ListChecks} title="Tasks" desc={`${todo.length} open`} />
          </div>
        </div>
      </div>
    </div>
  );
}

function Stat({ label, value, accent }: { label: string; value: number | string; accent: string }) {
  return (
    <Card className="p-4">
      <div className={`text-3xl font-semibold tabular-nums ${accent}`}>{value}</div>
      <div className="mt-1 text-xs text-zinc-400">{label}</div>
    </Card>
  );
}

function StatLink({
  href,
  icon: Icon,
  label,
  value,
  accent,
  sub,
}: {
  href: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  label: string;
  value: number | string;
  accent: string;
  sub?: string;
}) {
  return (
    <Link href={href}>
      <Card className="h-full p-4 transition hover:border-white/20">
        <div className="flex items-start justify-between">
          <div className={`text-3xl font-semibold tabular-nums ${accent}`}>{value}</div>
          <Icon size={16} className="text-zinc-600" />
        </div>
        <div className="mt-1 text-xs text-zinc-400">{label}</div>
        {sub && <div className="mt-0.5 truncate text-[11px] text-amber-300/80">{sub}</div>}
      </Card>
    </Link>
  );
}

function ModuleLink({
  href,
  icon: Icon,
  title,
  desc,
}: {
  href: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  title: string;
  desc: string;
}) {
  return (
    <Link href={href}>
      <Card className="flex items-center gap-3 p-3.5 transition hover:border-white/20">
        <div className="grid h-9 w-9 place-items-center rounded-lg bg-white/5 text-indigo-300">
          <Icon size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-zinc-100">{title}</div>
          <div className="truncate text-xs text-zinc-500">{desc}</div>
        </div>
        <ArrowRight size={16} className="text-zinc-600" />
      </Card>
    </Link>
  );
}
