"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  TerminalSquare,
  MessageSquareText,
  Briefcase,
  HeartPulse,
  ListChecks,
  Plus,
} from "lucide-react";
import type { Job, Task, Briefing } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useGlobal } from "@/lib/ws";
import { Card, PageTitle, StatusPill, Empty, Badge } from "@/components/ui";
import { timeAgo } from "@/lib/format";

function greeting() {
  const h = new Date().getHours();
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

export default function Dashboard() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [briefing, setBriefing] = useState<Briefing | null>(null);

  const refresh = useCallback(() => {
    api.jobs().then(setJobs).catch(() => {});
    api.tasks().then(setTasks).catch(() => {});
    api.briefing().then(setBriefing).catch(() => {});
  }, []);

  useEffect(() => refresh(), [refresh]);
  useGlobal(() => refresh());

  const active = jobs.filter((j) => ["running", "queued", "needs_input"].includes(j.status));
  const recent = jobs.slice(0, 6);
  const todo = tasks.filter((t) => t.status !== "done");

  return (
    <div className="mx-auto max-w-5xl">
      <PageTitle
        title={`${greeting()}.`}
        subtitle="Your command center for Claude Code, business, health, and tasks."
      />

      {briefing && (
        <Card className="mb-6 border-indigo-400/20 bg-indigo-500/5">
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

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Active jobs" value={active.length} accent="text-blue-300" />
        <Stat label="Open tasks" value={todo.length} accent="text-amber-300" />
        <Stat label="Total jobs" value={jobs.length} accent="text-indigo-300" />
        <Stat label="Done today" value={jobs.filter((j) => j.status === "succeeded").length} accent="text-emerald-300" />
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
            <ModuleLink href="/code" icon={TerminalSquare} title="Claude Code" desc="Run agents on your repos" live />
            <ModuleLink href="/chat" icon={MessageSquareText} title="Chat & Voice" desc="Talk to JARVIS" soon />
            <ModuleLink href="/business" icon={Briefcase} title="Business" desc="CRM & outreach" soon />
            <ModuleLink href="/health" icon={HeartPulse} title="Health" desc="Sleep & recovery" soon />
            <ModuleLink href="/tasks" icon={ListChecks} title="Tasks" desc={`${todo.length} open`} live />
          </div>
        </div>
      </div>
    </div>
  );
}

function Stat({ label, value, accent }: { label: string; value: number; accent: string }) {
  return (
    <Card className="p-4">
      <div className={`text-3xl font-semibold tabular-nums ${accent}`}>{value}</div>
      <div className="mt-1 text-xs text-zinc-400">{label}</div>
    </Card>
  );
}

function ModuleLink({
  href,
  icon: Icon,
  title,
  desc,
  live,
  soon,
}: {
  href: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  title: string;
  desc: string;
  live?: boolean;
  soon?: boolean;
}) {
  return (
    <Link href={href}>
      <Card className="flex items-center gap-3 p-3.5 transition hover:border-white/20">
        <div className="grid h-9 w-9 place-items-center rounded-lg bg-white/5 text-indigo-300">
          <Icon size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-sm font-medium text-zinc-100">
            {title}
            {soon && <span className="rounded bg-white/5 px-1.5 py-0.5 text-[10px] text-zinc-500">soon</span>}
          </div>
          <div className="truncate text-xs text-zinc-500">{desc}</div>
        </div>
        <ArrowRight size={16} className="text-zinc-600" />
      </Card>
    </Link>
  );
}
