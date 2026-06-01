"use client";
import { Sparkles, Check } from "lucide-react";
import { Card, PageTitle } from "./ui";

export function ComingSoon({
  title,
  subtitle,
  phase,
  features,
}: {
  title: string;
  subtitle: string;
  phase: number;
  features: string[];
}) {
  return (
    <div className="mx-auto max-w-2xl">
      <PageTitle title={title} subtitle={subtitle} />
      <Card>
        <div className="mb-4 inline-flex items-center gap-1.5 rounded-full bg-indigo-500/15 px-3 py-1 text-xs font-medium text-indigo-300">
          <Sparkles size={13} /> Arriving in Phase {phase}
        </div>
        <p className="mb-4 text-sm text-zinc-400">The foundation is wired. This module will deliver:</p>
        <ul className="flex flex-col gap-2.5">
          {features.map((f) => (
            <li key={f} className="flex items-start gap-2.5 text-sm text-zinc-200">
              <Check size={16} className="mt-0.5 shrink-0 text-emerald-400" />
              {f}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
