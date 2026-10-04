"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Workflow, Plus, Play, Pause, Archive, FlaskConical, RefreshCw, Trash2, Check, Clock, XCircle, FileCode2, Save, Undo2, FileText, Library } from "lucide-react";
import type { Protocol, ProtocolRun, ProtocolStatus, ProtocolTrigger, ProtocolDryRun, ProtocolPolicy, ProtocolDefinition, CapabilityTemplate } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useGlobalEvents } from "@/lib/ws";
import { Card, PageTitle, Button, Input, Select, Label, Empty, Textarea, Spinner } from "@/components/ui";
import { Pill, Drawer, ErrorBox, LoadingRows, Expandable, JsonView, AsyncButton, useAsync, useFlash, Segmented, Toggle, fmtDateTime, fmtMs, RiskBadge, PolicyPill } from "@/components/mk2";
import { timeAgo } from "@/lib/format";
import { triggerSummary, STATUS_TONE, validateDefinitionJson, sortProtocols, stepsOf, stepLabel, describeCron, humanMs, applyProtocolStatus } from "@/lib/protocols";

type StatusFilter = "all" | ProtocolStatus;

const RUN_TONE: Record<ProtocolRun["status"], "zinc" | "blue" | "emerald" | "red"> = {
  queued: "zinc",
  running: "blue",
  succeeded: "emerald",
  failed: "red",
  cancelled: "zinc",
};

const DEFAULT_DEFINITION: ProtocolDefinition = {
  kind: "toolchain",
  steps: [{ id: "step1", tool: "system_info", input: {}, onError: "stop" }],
};

export default function ProtocolsPage() {
  const list = useAsync<Protocol[]>(() => api.protocols(), []);
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [search, setSearch] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [view, setView] = useState<"protocols" | "library">("protocols");
  const { flash, node: flashNode } = useFlash();

  // Deep link: /protocols/?id=...
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("id");
    if (id) setOpenId(id);
  }, []);

  useGlobalEvents(["protocol_run", "protocol_debrief"], () => list.refresh());
  // Create/patch/delete/status changes from anywhere (API, DebriefCard on /jarvis, the agent).
  useGlobalEvents(["protocol_status"], (e) => {
    const next = applyProtocolStatus(list.data, e.data);
    if (next) list.setData(next);
    else list.refresh();
  });

  const protocols = useMemo(() => {
    let l = sortProtocols(list.data ?? []);
    if (filter !== "all") l = l.filter((p) => p.status === filter);
    if (search.trim()) {
      const q = search.toLowerCase();
      l = l.filter((p) => p.name.toLowerCase().includes(q) || p.goal.toLowerCase().includes(q));
    }
    return l;
  }, [list.data, filter, search]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: list.data?.length ?? 0 };
    for (const p of list.data ?? []) c[p.status] = (c[p.status] ?? 0) + 1;
    return c;
  }, [list.data]);

  return (
    <div className="mx-auto max-w-5xl">
      <PageTitle
        title="Protocols"
        subtitle="Crafted solutions JARVIS proposed or you wrote — reviewed, scheduled, and run."
        action={
          <div className="flex items-center gap-2">
            {flashNode}
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus size={15} className="sm:mr-1" />
              <span className="hidden sm:inline">New protocol</span>
            </Button>
            <Button variant="ghost" size="sm" onClick={() => list.refresh()} title="Refresh">
              <RefreshCw size={15} />
            </Button>
          </div>
        }
      />

      <div className="mb-3">
        <Segmented<"protocols" | "library">
          value={view}
          onChange={setView}
          ariaLabel="View"
          options={[
            { value: "protocols", label: "Protocols" },
            { value: "library", label: (<span className="inline-flex items-center gap-1"><Library size={13} /> Library</span>) },
          ]}
        />
      </div>

      {view === "library" && (
        <LibraryView
          onInstalled={(p) => {
            list.refresh();
            flash(`Installed "${p.name}" as a draft`);
            setView("protocols");
            setOpenId(p.id);
          }}
        />
      )}

      <div className={`mb-4 flex flex-col gap-2 sm:flex-row sm:items-center${view === "library" ? " hidden" : ""}`}>
        <Segmented<StatusFilter>
          size="sm"
          value={filter}
          onChange={setFilter}
          ariaLabel="Filter by status"
          options={(["all", "draft", "active", "paused", "archived"] as StatusFilter[]).map((s) => ({
            value: s,
            label: `${s[0].toUpperCase()}${s.slice(1)}${counts[s] ? ` (${counts[s]})` : ""}`,
          }))}
        />
        <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search protocols…" className="sm:ml-auto sm:max-w-xs" aria-label="Search protocols" />
      </div>

      {list.error && view === "protocols" && (
        <div className="mb-4">
          <ErrorBox onRetry={() => list.refresh(false)}>{list.error}</ErrorBox>
        </div>
      )}

      {view === "library" ? null : list.loading && !list.data ? (
        <LoadingRows n={4} />
      ) : protocols.length === 0 ? (
        <Empty>
          {counts.all === 0 ? (
            <>
              No protocols yet. Ask JARVIS for something recurring — &ldquo;check the site every morning&rdquo; — and it will propose one, or create one by hand.
            </>
          ) : (
            "Nothing matches."
          )}
        </Empty>
      ) : (
        <motion.div layout className="flex flex-col gap-2">
          <AnimatePresence initial={false}>
            {protocols.map((p) => (
              <motion.div key={p.id} layout initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
                <ProtocolRow p={p} onOpen={() => setOpenId(p.id)} />
              </motion.div>
            ))}
          </AnimatePresence>
        </motion.div>
      )}

      <ProtocolDrawer
        id={openId}
        onClose={() => {
          setOpenId(null);
          if (window.location.search) history.replaceState(null, "", location.pathname);
        }}
        onChanged={(msg) => {
          list.refresh();
          if (msg) flash(msg);
        }}
      />
      <CreateProtocolDrawer
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(p) => {
          list.refresh();
          flash(`Created "${p.name}"`);
          setOpenId(p.id);
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------

function ProtocolRow({ p, onOpen }: { p: Protocol; onOpen: () => void }) {
  return (
    <button onClick={onOpen} className="w-full text-left">
      <Card className="flex items-center gap-3 p-4 transition hover:border-white/20">
        <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-violet-500/15 text-violet-200">
          {p.kind === "script" ? <FileCode2 size={18} /> : <Workflow size={18} />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm font-medium text-zinc-100">{p.name}</span>
            <Pill tone={STATUS_TONE[p.status]} live={p.status === "active"}>
              {p.status}
            </Pill>
            {p.policy === "auto" && <Pill tone="emerald">auto</Pill>}
            {p.createdBy === "agent" && <Pill tone="violet">by JARVIS</Pill>}
          </div>
          {p.goal && <div className="mt-0.5 truncate text-xs text-zinc-400">{p.goal}</div>}
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-zinc-500">
            <span className="flex items-center gap-1">
              <Clock size={11} /> {triggerSummary(p.trigger)}
            </span>
            <span>{p.lastRunAt ? `last run ${timeAgo(p.lastRunAt)}` : "never run"}</span>
            <span>
              {p.runCount} run{p.runCount === 1 ? "" : "s"}
            </span>
          </div>
        </div>
      </Card>
    </button>
  );
}

// ---------------------------------------------------------------------------

function ProtocolDrawer({ id, onClose, onChanged }: { id: string | null; onClose: () => void; onChanged: (msg?: string) => void }) {
  const [p, setP] = useState<Protocol | null>(null);
  const [runs, setRuns] = useState<ProtocolRun[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [defText, setDefText] = useState("");
  const [defErr, setDefErr] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [trigger, setTrigger] = useState<ProtocolTrigger>({ type: "manual" });
  const [policy, setPolicy] = useState<ProtocolPolicy>("ask");
  const [report, setReport] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [dry, setDry] = useState<ProtocolDryRun | null>(null);
  const [openRun, setOpenRun] = useState<ProtocolRun | null>(null);
  const [tab, setTab] = useState<"overview" | "edit" | "runs">("overview");

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    try {
      const r = await api.protocol(id);
      setP(r.protocol);
      setRuns(r.runs ?? []);
      setName(r.protocol.name);
      setGoal(r.protocol.goal);
      setTrigger(r.protocol.trigger);
      setPolicy(r.protocol.policy);
      setReport(!!r.protocol.report);
      setDefText(JSON.stringify(r.protocol.definition, null, 2));
      setDefErr(null);
      setDirty(false);
      setDry(null);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    setP(null);
    setRuns([]);
    setTab("overview");
    setOpenRun(null);
    if (id) load();
  }, [id, load]);

  // Live run updates.
  useGlobalEvents(["protocol_run"], (e) => {
    const run = e.data as Partial<ProtocolRun> | undefined;
    if (!id || !run || run.protocolId !== id) return;
    setRuns((prev) => {
      if (run.id && prev.some((r) => r.id === run.id)) return prev.map((r) => (r.id === run.id ? { ...r, ...run } : r));
      if (run.id && run.status) return [run as ProtocolRun, ...prev];
      return prev;
    });
    if (run.id && openRun?.id === run.id) setOpenRun((prev) => (prev ? { ...prev, ...run } : prev));
    if (run.status === "succeeded" || run.status === "failed" || run.status === "cancelled") load();
  });

  async function setStatus(status: ProtocolStatus) {
    if (!p) return;
    setP(await api.setProtocolStatus(p.id, status));
    onChanged(`${p.name}: ${status}`);
  }
  async function runNow() {
    if (!p) return;
    const r = await api.runProtocol(p.id);
    setRuns((prev) => [r, ...prev.filter((x) => x.id !== r.id)]);
    setTab("runs");
    onChanged("Run queued");
  }
  async function dryRun() {
    if (!p) return;
    setDry(await api.dryRunProtocol(p.id));
  }
  async function save() {
    if (!p) return;
    const v = validateDefinitionJson(defText);
    if (!v.ok) {
      setDefErr(v.error);
      throw new Error(v.error);
    }
    const body = { name: name.trim(), goal: goal.trim(), definition: v.value, trigger, policy, report };
    if (!body.name) throw new Error("Name is required");
    const r = await api.updateProtocol(p.id, body);
    setP(r);
    setDirty(false);
    setDefText(JSON.stringify(r.definition, null, 2));
    onChanged("Saved");
  }
  async function remove() {
    if (!p || !confirm(`Delete "${p.name}" permanently? Runs and logs go with it.`)) return;
    await api.deleteProtocol(p.id);
    onChanged("Deleted");
    onClose();
  }
  async function cancelRun(runId: string) {
    await api.cancelProtocolRun(runId);
    load();
  }
  async function rollback(runId: string) {
    const res = await api.rollbackProtocolRun(runId);
    onChanged(res.failed ? `Rollback: ${res.failed} undo step(s) failed` : `Rolled back ${res.executed} step(s)`);
    load();
  }

  const steps = stepsOf(p?.definition);

  return (
    <Drawer
      open={!!id}
      onClose={onClose}
      wide
      title={p?.name ?? "Protocol"}
      subtitle={
        p && (
          <span className="flex flex-wrap items-center gap-2">
            <Pill tone={STATUS_TONE[p.status]} live={p.status === "active"}>
              {p.status}
            </Pill>
            <Pill tone="zinc">{p.kind}</Pill>
            <PolicyPill policy={p.policy} />
            <span>{triggerSummary(p.trigger)}</span>
          </span>
        )
      }
      footer={
        p && (
          <div className="flex flex-wrap items-center gap-2">
            {p.status !== "active" && p.status !== "archived" && (
              <AsyncButton variant="success" size="sm" onClick={() => setStatus("active")} onError={setErr}>
                <Check size={14} className="mr-1 inline" /> Activate
              </AsyncButton>
            )}
            {p.status === "active" && (
              <AsyncButton variant="ghost" size="sm" onClick={() => setStatus("paused")} onError={setErr}>
                <Pause size={14} className="mr-1 inline" /> Pause
              </AsyncButton>
            )}
            {p.status !== "archived" && (
              <AsyncButton variant="ghost" size="sm" onClick={() => setStatus("archived")} onError={setErr}>
                <Archive size={14} className="mr-1 inline" /> Archive
              </AsyncButton>
            )}
            {p.status === "archived" && (
              <AsyncButton variant="ghost" size="sm" onClick={() => setStatus("draft")} onError={setErr}>
                Restore to draft
              </AsyncButton>
            )}
            <AsyncButton size="sm" onClick={runNow} onError={setErr} disabled={p.status === "archived"}>
              <Play size={14} className="mr-1 inline" /> Run now
            </AsyncButton>
            <AsyncButton variant="ghost" size="sm" onClick={dryRun} onError={setErr}>
              <FlaskConical size={14} className="mr-1 inline" /> Dry run
            </AsyncButton>
            <AsyncButton variant="ghost" size="sm" onClick={remove} onError={setErr} className="ml-auto text-red-200" title="Delete">
              <Trash2 size={14} />
            </AsyncButton>
          </div>
        )
      }
    >
      {err && (
        <div className="mb-3">
          <ErrorBox onRetry={load}>{err}</ErrorBox>
        </div>
      )}
      {loading && !p ? (
        <LoadingRows n={4} />
      ) : p ? (
        <div className="flex flex-col gap-4">
          <Segmented
            value={tab}
            onChange={setTab}
            ariaLabel="Section"
            options={[
              { value: "overview", label: "Overview" },
              { value: "edit", label: dirty ? "Edit •" : "Edit" },
              { value: "runs", label: `Runs (${runs.length})` },
            ]}
          />

          {tab === "overview" && (
            <>
              {p.goal && (
                <div>
                  <Label>Goal</Label>
                  <p className="text-sm text-zinc-200">{p.goal}</p>
                </div>
              )}
              <div className="grid grid-cols-2 gap-3 text-xs">
                <Fact label="Trigger" value={triggerSummary(p.trigger)} />
                <Fact label="Policy" value={p.policy === "auto" ? "auto — runs auto-policy tools without asking" : "ask — approvals for anything non-read"} />
                <Fact label="Created" value={`${p.createdBy} · ${fmtDateTime(p.createdAt)}`} />
                <Fact label="Runs" value={`${p.runCount}${p.lastRunAt ? ` · last ${timeAgo(p.lastRunAt)}` : ""}`} />
                <Fact label="Run report" value={p.report ? "on — a ≤ 60-word report is delivered after each run" : "off"} />
              </div>
              {steps.length > 0 && (
                <div>
                  <Label>Steps</Label>
                  <ol className="space-y-1.5">
                    {steps.map((s, i) => (
                      <li key={s.id} className="flex items-start gap-2 rounded-lg bg-black/20 px-2.5 py-2 text-sm">
                        <span className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-md bg-white/5 text-[10px] text-zinc-400">{i + 1}</span>
                        <div className="min-w-0 flex-1">
                          <span className="mono text-[12px] text-indigo-200">{stepLabel(s)}</span>
                          <span className="ml-2 text-[10px] text-zinc-500">id {s.id}</span>
                          {s.note && <div className="text-xs text-zinc-400">{s.note}</div>}
                          {"input" in s && s.input && Object.keys(s.input).length > 0 && (
                            <Expandable summary="input" className="mt-1">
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
                <div>
                  <Label>Script</Label>
                  <JsonView value={p.definition.source} maxHeight="max-h-72" />
                </div>
              )}
              {dry && (
                <div>
                  <Label>Dry run — resolved plan</Label>
                  <DryRunView d={dry} />
                </div>
              )}
            </>
          )}

          {tab === "edit" && (
            <div className="flex flex-col gap-3">
              <div>
                <Label>Name</Label>
                <Input
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setDirty(true);
                  }}
                />
              </div>
              <div>
                <Label>Goal</Label>
                <Textarea
                  rows={2}
                  value={goal}
                  onChange={(e) => {
                    setGoal(e.target.value);
                    setDirty(true);
                  }}
                />
              </div>
              <TriggerEditor
                value={trigger}
                onChange={(t) => {
                  setTrigger(t);
                  setDirty(true);
                }}
              />
              <div className="flex items-center justify-between rounded-xl border border-white/10 px-3 py-2">
                <div>
                  <div className="text-sm text-zinc-200">Run automatically</div>
                  <div className="text-[11px] text-zinc-500">auto: tools with policy auto run unprompted; others still ask. ask: every non-read step asks.</div>
                </div>
                <Toggle
                  checked={policy === "auto"}
                  onChange={(v) => {
                    setPolicy(v ? "auto" : "ask");
                    setDirty(true);
                  }}
                  label="Policy auto"
                />
              </div>
              <div>
                <Label>Definition (JSON)</Label>
                <Textarea
                  rows={14}
                  spellCheck={false}
                  className={`mono text-xs ${defErr ? "border-red-400/60" : ""}`}
                  value={defText}
                  onChange={(e) => {
                    setDefText(e.target.value);
                    setDirty(true);
                    const v = validateDefinitionJson(e.target.value);
                    setDefErr(v.ok ? null : v.error);
                  }}
                />
                {defErr ? (
                  <div className="mt-1 text-xs text-red-300">{defErr}</div>
                ) : (
                  <div className="mt-1 text-[11px] text-zinc-500">
                    Templates: <code className="mono">{"{{steps.<id>.output}}"}</code>, <code className="mono">{"{{event.*}}"}</code>, <code className="mono">{"{{now}}"}</code>
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2">
                <AsyncButton onClick={save} disabled={!dirty || !!defErr} onError={setErr}>
                  <Save size={14} className="mr-1 inline" /> Save changes
                </AsyncButton>
                <Button variant="ghost" onClick={load} disabled={!dirty}>
                  Revert
                </Button>
              </div>
            </div>
          )}

          {tab === "runs" && (
            <div className="flex flex-col gap-2">
              {runs.length === 0 ? (
                <Empty>No runs yet.</Empty>
              ) : (
                runs.map((r) => (
                  <RunRow key={r.id} r={r} open={openRun?.id === r.id} onToggle={() => setOpenRun(openRun?.id === r.id ? null : r)} onCancel={() => cancelRun(r.id)} onRollback={() => rollback(r.id)} />
                ))
              )}
            </div>
          )}
        </div>
      ) : null}
    </Drawer>
  );
}

function Fact({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="rounded-lg bg-black/20 px-2.5 py-2">
      <div className="text-[10px] uppercase tracking-wider text-zinc-500">{label}</div>
      <div className="text-zinc-200">{value}</div>
    </div>
  );
}

function DryRunView({ d }: { d: ProtocolDryRun }) {
  if (d.script !== undefined) {
    return (
      <div>
        <div className="mb-1 text-[11px] text-zinc-500">Script that would run{d.timeoutMs ? ` (timeout ${fmtMs(d.timeoutMs)})` : ""}:</div>
        <JsonView value={d.script} maxHeight="max-h-72" />
      </div>
    );
  }
  return (
    <ol className="space-y-1.5">
      {(d.steps ?? []).map((s, i) => (
        <li key={s.id} className="rounded-lg border border-white/10 bg-black/20 px-2.5 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="grid h-5 w-5 place-items-center rounded-md bg-white/5 text-[10px] text-zinc-400">{i + 1}</span>
            <span className="mono text-indigo-200">{s.tool ?? `agent: ${s.agentGoal ?? ""}`}</span>
            {s.risk && <RiskBadge risk={s.risk} />}
            {s.policy && <PolicyPill policy={s.policy} />}
            {s.onError === "continue" && <span className="text-[10px] text-zinc-500">continue on error</span>}
          </div>
          {s.resolvedInput !== undefined && <JsonView value={s.resolvedInput} className="mt-1.5" maxHeight="max-h-40" />}
          {s.undo && (
            <div className="mt-1.5 flex items-start gap-1.5 text-[11px] text-amber-200/90">
              <Undo2 size={12} className="mt-0.5 shrink-0" />
              <span>
                undo: <span className="mono">{s.undo.tool}</span> <span className="mono text-zinc-400">{JSON.stringify(s.undo.input)}</span>
              </span>
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}

function RunRow({ r, open, onToggle, onCancel, onRollback }: { r: ProtocolRun; open: boolean; onToggle: () => void; onCancel: () => void; onRollback: () => Promise<void> }) {
  const live = r.status === "running" || r.status === "queued";
  const undo = r.undoPlan ?? [];
  const pendingUndo = undo.filter((u) => !u.done).length;
  const [rbErr, setRbErr] = useState<string | null>(null);
  const dur = r.startedAt ? (r.finishedAt ?? Date.now()) - r.startedAt : null;
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.02]">
      <button onClick={onToggle} aria-expanded={open} className="flex w-full items-center gap-3 px-3 py-2.5 text-left">
        <Pill tone={RUN_TONE[r.status]} live={live}>
          {r.status}
        </Pill>
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs text-zinc-200">
            {r.outputText ? r.outputText.split("\n")[0] : r.error ? r.error : `trigger ${r.trigger}`}
          </div>
          <div className="text-[10px] text-zinc-500">
            {fmtDateTime(r.startedAt ?? r.createdAt)}
            {dur != null ? ` · ${fmtMs(dur)}` : ""} · {r.trigger} · {r.log?.length ?? 0} log lines
          </div>
        </div>
        {live && (
          <span
            role="button"
            tabIndex={0}
            onClick={(e) => {
              e.stopPropagation();
              onCancel();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.stopPropagation();
                onCancel();
              }
            }}
            className="flex items-center gap-1 text-[11px] text-red-300 hover:text-red-200"
          >
            <XCircle size={13} /> cancel
          </span>
        )}
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="overflow-hidden">
            <div className="border-t border-white/5 px-3 py-2">
              {r.error && <div className="mb-2 text-xs text-red-300">{r.error}</div>}
              {r.reportText && (
                <div className="mb-2 rounded-lg border border-indigo-400/20 bg-indigo-500/10 p-2">
                  <div className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-indigo-200/80">
                    <FileText size={11} /> Report
                  </div>
                  <p className="mt-0.5 text-xs text-zinc-100">{r.reportText}</p>
                </div>
              )}
              {undo.length > 0 && (
                <div className="mb-2 rounded-lg border border-amber-400/20 bg-amber-500/5 p-2">
                  <div className="flex items-center gap-2">
                    <div className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-amber-200/80">
                      <Undo2 size={11} /> Undo plan · {undo.length} step{undo.length === 1 ? "" : "s"}
                      {pendingUndo === 0 ? " · rolled back" : ""}
                    </div>
                    {!live && pendingUndo > 0 && (
                      <AsyncButton size="sm" variant="ghost" className="ml-auto text-amber-200" onClick={onRollback} onError={setRbErr}>
                        <Undo2 size={13} className="mr-1 inline" /> Rollback
                      </AsyncButton>
                    )}
                  </div>
                  {rbErr && <div className="mt-1 text-xs text-red-300">{rbErr}</div>}
                  <ol className="mono mt-1 space-y-0.5 text-[11px] text-zinc-300">
                    {undo.map((u, i) => (
                      <li key={i} className={u.done ? (u.ok ? "text-emerald-200/80" : "text-red-300") : ""}>
                        {u.done ? (u.ok ? "✓" : "✗") : "·"} {u.tool} <span className="text-zinc-500">[{u.step}]</span>
                        {u.summary ? <span className="text-zinc-500"> — {u.summary}</span> : null}
                      </li>
                    ))}
                  </ol>
                </div>
              )}
              {r.outputText && (
                <div className="mb-2">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500">Output</div>
                  <pre className="mono max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-black/30 p-2 text-[11px] text-zinc-200">{r.outputText}</pre>
                </div>
              )}
              <div className="text-[10px] uppercase tracking-wider text-zinc-500">Log</div>
              {(r.log ?? []).length === 0 ? (
                <div className="py-1 text-xs text-zinc-500">{live ? <span className="flex items-center gap-2"><Spinner className="h-3 w-3" /> waiting for output…</span> : "No log entries."}</div>
              ) : (
                <div className="mono mt-1 max-h-72 overflow-auto rounded-lg bg-black/30 p-2 text-[11px] leading-relaxed">
                  {r.log.map((l, i) => (
                    <div key={i} className={`flex gap-2 ${l.level === "error" ? "text-red-300" : l.level === "warn" ? "text-amber-200" : l.level === "debug" ? "text-zinc-500" : "text-zinc-300"}`}>
                      <span className="shrink-0 text-zinc-600">{new Date(l.at).toLocaleTimeString([], { hour12: false })}</span>
                      {l.step && <span className="shrink-0 text-indigo-300">[{l.step}]</span>}
                      <span className="whitespace-pre-wrap break-words">{l.message}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// ---------------------------------------------------------------------------

function LibraryView({ onInstalled }: { onInstalled: (p: Protocol) => void }) {
  const lib = useAsync<CapabilityTemplate[]>(() => api.capabilityLibrary(), []);
  const [params, setParams] = useState<Record<string, Record<string, string>>>({});
  if (lib.error) return <ErrorBox onRetry={() => lib.refresh(false)}>{lib.error}</ErrorBox>;
  if (lib.loading && !lib.data) return <LoadingRows n={3} />;
  const templates = lib.data ?? [];
  if (!templates.length) return <Empty>The capability library is empty.</Empty>;
  const trig = (t: unknown): string => {
    const x = t as { type?: string; expr?: string; eventType?: string; everyMs?: number } | undefined;
    if (!x?.type || x.type === "manual") return "manual";
    if (x.type === "cron") return `cron ${x.expr ?? ""}`.trim();
    if (x.type === "event") return `on ${x.eventType ?? "event"}`;
    if (x.type === "interval") return `every ${x.everyMs ? humanMs(x.everyMs) : "interval"}`;
    return x.type;
  };
  return (
    <div className="mb-6 grid gap-3 md:grid-cols-2">
      {templates.map((t) => {
        const values = params[t.id] ?? {};
        const coerce = (key: string, raw: string | undefined, def: unknown): string | number | boolean | undefined => {
          if (raw === undefined || raw === "") return undefined;
          if (typeof def === "number") return Number.isFinite(Number(raw)) ? Number(raw) : raw;
          if (typeof def === "boolean") return raw === "true";
          return raw;
        };
        return (
          <Card key={t.id} className="flex flex-col gap-2 p-4">
            <div className="flex items-start gap-2">
              <Workflow size={16} className="mt-0.5 shrink-0 text-indigo-300" />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-zinc-100">{t.name}</div>
                <p className="text-xs text-zinc-400">{t.goal}</p>
              </div>
              {t.report && <Pill tone="blue">report</Pill>}
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-zinc-500">
              <span>{trig(t.trigger)}</span>
              <span>policy {t.policy}</span>
              {t.touches.length > 0 && <span>touches {t.touches.join(", ")}</span>}
            </div>
            {t.params.length > 0 && (
              <div className="grid gap-2 sm:grid-cols-2">
                {t.params.map((pr) => (
                  <label key={pr.key} className="flex flex-col gap-1 text-[11px] text-zinc-400">
                    {pr.label}
                    <Input
                      value={values[pr.key] ?? ""}
                      placeholder={pr.default !== undefined ? String(pr.default) : "required"}
                      onChange={(e) => setParams((prev) => ({ ...prev, [t.id]: { ...(prev[t.id] ?? {}), [pr.key]: e.target.value } }))}
                    />
                  </label>
                ))}
              </div>
            )}
            {t.riskSummary && <p className="text-[11px] text-zinc-500">Risk: {t.riskSummary}</p>}
            <div className="mt-auto flex justify-end">
              <AsyncButton
                size="sm"
                onClick={async () => {
                  const out: Record<string, string | number | boolean> = {};
                  for (const pr of t.params) {
                    const v = coerce(pr.key, values[pr.key], pr.default);
                    if (v !== undefined) out[pr.key] = v;
                  }
                  const res = await api.installCapability(t.id, out);
                  onInstalled(res.protocol);
                }}
              >
                <Plus size={14} className="mr-1 inline" /> Install as draft
              </AsyncButton>
            </div>
          </Card>
        );
      })}
    </div>
  );
}

export function TriggerEditor({ value, onChange }: { value: ProtocolTrigger; onChange: (t: ProtocolTrigger) => void }) {
  const type = value.type;
  const [intervalUnit, setIntervalUnit] = useState<"min" | "hour" | "day">(
    value.type === "interval" ? (value.everyMs % 86_400_000 === 0 ? "day" : value.everyMs % 3_600_000 === 0 ? "hour" : "min") : "min",
  );
  const unitMs = { min: 60_000, hour: 3_600_000, day: 86_400_000 }[intervalUnit];
  const cronDesc = value.type === "cron" ? describeCron(value.expr) : "";
  const cronParts = value.type === "cron" ? value.expr.trim().split(/\s+/).length : 0;
  return (
    <div className="rounded-xl border border-white/10 p-3">
      <Label>Trigger</Label>
      <Segmented<ProtocolTrigger["type"]>
        size="sm"
        value={type}
        ariaLabel="Trigger type"
        onChange={(t) => {
          if (t === "manual") onChange({ type: "manual" });
          else if (t === "cron") onChange({ type: "cron", expr: "0 8 * * *" });
          else if (t === "interval") onChange({ type: "interval", everyMs: 30 * 60_000 });
          else onChange({ type: "event", eventType: "job.finished" });
        }}
        options={[
          { value: "manual", label: "Manual" },
          { value: "cron", label: "Cron" },
          { value: "interval", label: "Interval" },
          { value: "event", label: "Event" },
        ]}
      />
      <div className="mt-3">
        {value.type === "manual" && <p className="text-xs text-zinc-500">Runs only when you or JARVIS start it.</p>}
        {value.type === "cron" && (
          <div>
            <Input value={value.expr} onChange={(e) => onChange({ type: "cron", expr: e.target.value })} placeholder="m h dom mon dow" className="mono" />
            <div className={`mt-1 text-[11px] ${cronParts === 5 ? "text-zinc-500" : "text-red-300"}`}>
              {cronParts === 5 ? cronDesc || "5-field cron in your timezone" : "Needs 5 fields: minute hour day-of-month month day-of-week"}
            </div>
            <div className="mt-1.5 flex flex-wrap gap-1">
              {[
                ["0 8 * * *", "daily 08:00"],
                ["0 9 * * 1-5", "weekdays 09:00"],
                ["*/30 * * * *", "every 30 min"],
                ["0 18 * * 5", "Fridays 18:00"],
              ].map(([x, l]) => (
                <button key={x} type="button" onClick={() => onChange({ type: "cron", expr: x })} className="rounded-md border border-white/10 px-2 py-0.5 text-[10px] text-zinc-400 hover:text-zinc-200">
                  {l}
                </button>
              ))}
            </div>
          </div>
        )}
        {value.type === "interval" && (
          <div className="flex items-center gap-2">
            <span className="text-xs text-zinc-400">Every</span>
            <Input
              type="number"
              min={1}
              className="w-24"
              value={Math.max(1, Math.round(value.everyMs / unitMs))}
              onChange={(e) => onChange({ type: "interval", everyMs: Math.max(60_000, (Number(e.target.value) || 1) * unitMs) })}
            />
            <Select
              className="w-28"
              value={intervalUnit}
              onChange={(e) => {
                const u = e.target.value as "min" | "hour" | "day";
                const n = Math.max(1, Math.round(value.everyMs / unitMs));
                setIntervalUnit(u);
                onChange({ type: "interval", everyMs: n * { min: 60_000, hour: 3_600_000, day: 86_400_000 }[u] });
              }}
            >
              <option value="min">minutes</option>
              <option value="hour">hours</option>
              <option value="day">days</option>
            </Select>
            <span className="text-[11px] text-zinc-500">({humanMs(value.everyMs)})</span>
          </div>
        )}
        {value.type === "event" && (
          <div className="flex flex-col gap-2">
            <div>
              <Label>Event type</Label>
              <Input value={value.eventType} onChange={(e) => onChange({ ...value, eventType: e.target.value })} placeholder="gmail.new, job.finished, system.battery_low…" className="mono" />
            </div>
            <div>
              <Label>Filter (JSON, matched against event.data)</Label>
              <EventFilterInput value={value.filter} onChange={(f) => onChange({ ...value, filter: f })} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function EventFilterInput({ value, onChange }: { value?: Record<string, unknown>; onChange: (f: Record<string, unknown> | undefined) => void }) {
  const [text, setText] = useState(value && Object.keys(value).length ? JSON.stringify(value) : "");
  const [bad, setBad] = useState(false);
  return (
    <div>
      <Input
        value={text}
        className={`mono ${bad ? "border-red-400/60" : ""}`}
        placeholder='{"project":"fox-golf"}'
        onChange={(e) => {
          setText(e.target.value);
          if (!e.target.value.trim()) {
            setBad(false);
            onChange(undefined);
            return;
          }
          try {
            const v = JSON.parse(e.target.value);
            if (v && typeof v === "object" && !Array.isArray(v)) {
              setBad(false);
              onChange(v);
            } else setBad(true);
          } catch {
            setBad(true);
          }
        }}
      />
      {bad && <div className="mt-1 text-[11px] text-red-300">Must be a JSON object.</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------

function CreateProtocolDrawer({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (p: Protocol) => void }) {
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [kind, setKind] = useState<"toolchain" | "script">("toolchain");
  const [trigger, setTrigger] = useState<ProtocolTrigger>({ type: "manual" });
  const [policy, setPolicy] = useState<ProtocolPolicy>("ask");
  const [defText, setDefText] = useState(JSON.stringify(DEFAULT_DEFINITION, null, 2));
  const [defErr, setDefErr] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName("");
    setGoal("");
    setKind("toolchain");
    setTrigger({ type: "manual" });
    setPolicy("ask");
    setDefText(JSON.stringify(DEFAULT_DEFINITION, null, 2));
    setDefErr(null);
    setErr(null);
  }, [open]);

  function switchKind(k: "toolchain" | "script") {
    setKind(k);
    setDefText(
      k === "script"
        ? JSON.stringify(
            {
              kind: "script",
              source: `// Runs with bun; JARVIS_API + JARVIS_TOKEN are in env.\nconst r = await fetch(process.env.JARVIS_API + "/api/tools/call", {\n  method: "POST",\n  headers: { "content-type": "application/json", "X-Jarvis-Internal": process.env.JARVIS_TOKEN! },\n  body: JSON.stringify({ name: "system_info", input: {} }),\n});\nconsole.log(await r.text());\n`,
              timeoutMs: 600000,
            },
            null,
            2,
          )
        : JSON.stringify(DEFAULT_DEFINITION, null, 2),
    );
    setDefErr(null);
  }

  async function create() {
    const v = validateDefinitionJson(defText);
    if (!v.ok) throw new Error(v.error);
    if (v.value.kind !== kind) throw new Error(`Definition kind must be "${kind}"`);
    if (!name.trim()) throw new Error("Name is required");
    // `kind` lives on the definition (CreateProtocolRequest has no top-level kind).
    const p = await api.createProtocol({ name: name.trim(), goal: goal.trim(), definition: v.value, trigger, policy, status: "draft", createdBy: "user" });
    onCreated(p);
    onClose();
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      wide
      title="New protocol"
      subtitle="Hand-written. JARVIS can also propose one from chat."
      footer={
        <div className="flex items-center justify-between gap-2">
          {err ? <span className="truncate text-xs text-red-300">{err}</span> : <span />}
          <div className="flex gap-2">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <AsyncButton onClick={create} onError={setErr} disabled={!name.trim() || !!defErr}>
              Create draft
            </AsyncButton>
          </div>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        <div>
          <Label>Name</Label>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Morning site check" />
        </div>
        <div>
          <Label>Goal</Label>
          <Textarea rows={2} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="What this protocol achieves, in one or two lines." />
        </div>
        <div>
          <Label>Kind</Label>
          <Segmented
            value={kind}
            onChange={switchKind}
            options={[
              { value: "toolchain", label: "Toolchain (steps)" },
              { value: "script", label: "Script (TypeScript)" },
            ]}
          />
        </div>
        <TriggerEditor value={trigger} onChange={setTrigger} />
        <div className="flex items-center justify-between rounded-xl border border-white/10 px-3 py-2">
          <div>
            <div className="text-sm text-zinc-200">Run automatically</div>
            <div className="text-[11px] text-zinc-500">Off = ask before any non-read step.</div>
          </div>
          <Toggle checked={policy === "auto"} onChange={(v) => setPolicy(v ? "auto" : "ask")} label="Policy auto" />
        </div>
        <div>
          <Label>Definition (JSON)</Label>
          <Textarea
            rows={14}
            spellCheck={false}
            className={`mono text-xs ${defErr ? "border-red-400/60" : ""}`}
            value={defText}
            onChange={(e) => {
              setDefText(e.target.value);
              const v = validateDefinitionJson(e.target.value);
              setDefErr(v.ok ? null : v.error);
            }}
          />
          {defErr && <div className="mt-1 text-xs text-red-300">{defErr}</div>}
        </div>
      </div>
    </Drawer>
  );
}
