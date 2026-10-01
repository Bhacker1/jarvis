"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { motion } from "framer-motion";
import { Workflow, Play, Check, Trash2, ExternalLink, Shield, Zap, Clock } from "lucide-react";
import type { Protocol } from "@jarvis/shared";
import { api } from "@/lib/api";
import { Button, Spinner, cn } from "./ui";
import { Pill, Expandable, JsonView, ErrorBox, PolicyPill } from "./mk2";
import { triggerSummary, stepsOf, stepLabel, touchesOf, riskSummaryOf, isToolStep, STATUS_TONE } from "@/lib/protocols";

/** Debrief card for a protocol the agent just proposed (protocol_debrief event).
 *  Fetches /api/protocols/:id and offers Approve & activate / Run once / Discard. */
export function DebriefCard({ protocolId, initial }: { protocolId: string; initial?: Protocol }) {
  const [p, setP] = useState<Protocol | null>(initial ?? null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api.protocol(protocolId);
      setP(r.protocol);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [protocolId]);

  useEffect(() => {
    if (!initial) load();
  }, [initial, load]);

  async function act(kind: "activate" | "run" | "discard") {
    if (!p) return;
    setBusy(kind);
    setNote(null);
    setErr(null);
    try {
      if (kind === "activate") {
        setP(await api.setProtocolStatus(p.id, "active"));
        setNote("Activated. It will run on its trigger.");
      } else if (kind === "run") {
        const run = await api.runProtocol(p.id);
        setNote(`Run ${run.id.slice(0, 8)} queued — progress on the Protocols page.`);
        load();
      } else {
        setP(await api.setProtocolStatus(p.id, "archived"));
        setNote("Discarded.");
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const steps = stepsOf(p?.definition);
  const touches = touchesOf(p?.definition);
  const risk = riskSummaryOf(p?.definition);
  const isDraft = p?.status === "draft";

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      className="rounded-2xl border border-violet-400/25 bg-violet-500/[0.07] p-4"
    >
      <div className="flex items-start gap-3">
        <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-violet-400/15 text-violet-200">
          <Workflow size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-violet-200/80">Protocol debrief</span>
            {p && <Pill tone={STATUS_TONE[p.status]}>{p.status}</Pill>}
            {p && <Pill tone="zinc">{p.kind}</Pill>}
          </div>
          {!p && !err && (
            <div className="mt-2 flex items-center gap-2 text-sm text-zinc-400">
              <Spinner /> Loading protocol…
            </div>
          )}
          {err && (
            <div className="mt-2">
              <ErrorBox onRetry={load}>{err}</ErrorBox>
            </div>
          )}
          {p && (
            <>
              <h3 className="mt-1 text-base font-semibold text-white">{p.name}</h3>
              {p.goal && <p className="mt-0.5 text-sm text-zinc-200">{p.goal}</p>}

              <div className="mt-3 grid gap-2 text-xs sm:grid-cols-2">
                <Fact icon={Clock} label="Trigger" value={triggerSummary(p.trigger)} />
                <Fact
                  icon={Shield}
                  label="Policy"
                  value={
                    <span className="flex items-center gap-1.5">
                      <PolicyPill policy={p.policy} />
                      <span className="text-zinc-400">{p.policy === "auto" ? "runs auto-tools without asking" : "asks before acting"}</span>
                    </span>
                  }
                />
                {touches.length > 0 && (
                  <Fact
                    icon={Zap}
                    label="Touches"
                    value={
                      <span className="flex flex-wrap gap-1">
                        {touches.map((t) => (
                          <Pill key={t} tone="indigo">
                            {t}
                          </Pill>
                        ))}
                      </span>
                    }
                  />
                )}
                {risk && <Fact icon={Shield} label="Risk" value={risk} />}
              </div>

              {steps.length > 0 && (
                <div className="mt-3">
                  <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                    Steps ({steps.length})
                  </div>
                  <ol className="space-y-1">
                    {steps.map((s, i) => (
                      <li key={s.id} className="flex items-start gap-2 text-sm">
                        <span className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-md bg-white/5 text-[10px] text-zinc-400">
                          {i + 1}
                        </span>
                        <div className="min-w-0 flex-1">
                          <span className={cn("mono text-[12px]", isToolStep(s) ? "text-indigo-200" : "text-violet-200")}>
                            {stepLabel(s)}
                          </span>
                          {s.note && <span className="ml-2 text-xs text-zinc-400">{s.note}</span>}
                          {s.onError === "continue" && <span className="ml-2 text-[10px] text-zinc-500">continue on error</span>}
                          {isToolStep(s) && s.input && Object.keys(s.input).length > 0 && (
                            <Expandable summary="input" className="mt-0.5">
                              <JsonView value={s.input} maxHeight="max-h-32" />
                            </Expandable>
                          )}
                        </div>
                      </li>
                    ))}
                  </ol>
                </div>
              )}
              {p.definition.kind === "script" && (
                <Expandable summary="Show script source" className="mt-3">
                  <JsonView value={p.definition.source} maxHeight="max-h-56" />
                </Expandable>
              )}

              {note && <div className="mt-3 text-xs text-emerald-300">{note}</div>}

              <div className="mt-3 flex flex-wrap gap-2">
                {isDraft && (
                  <Button variant="success" size="sm" disabled={!!busy} onClick={() => act("activate")}>
                    {busy === "activate" ? <Spinner className="h-3.5 w-3.5" /> : <Check size={14} className="mr-1 inline" />}
                    Approve &amp; activate
                  </Button>
                )}
                {p.status !== "archived" && (
                  <Button variant="ghost" size="sm" disabled={!!busy} onClick={() => act("run")}>
                    {busy === "run" ? <Spinner className="h-3.5 w-3.5" /> : <Play size={14} className="mr-1 inline" />}
                    Run once
                  </Button>
                )}
                {p.status !== "archived" && (
                  <Button variant="ghost" size="sm" disabled={!!busy} onClick={() => act("discard")} className="text-red-200">
                    {busy === "discard" ? <Spinner className="h-3.5 w-3.5" /> : <Trash2 size={14} className="mr-1 inline" />}
                    Discard
                  </Button>
                )}
                <Link
                  href={`/protocols/?id=${encodeURIComponent(p.id)}`}
                  className="ml-auto flex items-center gap-1 self-center text-xs text-indigo-300 hover:text-indigo-200"
                >
                  Edit <ExternalLink size={12} />
                </Link>
              </div>
            </>
          )}
        </div>
      </div>
    </motion.div>
  );
}

function Fact({
  icon: Icon,
  label,
  value,
}: {
  icon: React.ComponentType<{ size?: number; className?: string }>;
  label: string;
  value: React.ReactNode;
}) {
  return (
    <div className="flex items-start gap-2 rounded-lg bg-black/20 px-2.5 py-2">
      <Icon size={13} className="mt-0.5 shrink-0 text-zinc-500" />
      <div className="min-w-0">
        <div className="text-[10px] uppercase tracking-wider text-zinc-500">{label}</div>
        <div className="text-zinc-200">{value}</div>
      </div>
    </div>
  );
}
