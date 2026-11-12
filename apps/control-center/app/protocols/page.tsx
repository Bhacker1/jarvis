"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Workflow, Plus, Play, Pause, Archive, FlaskConical, RefreshCw, Trash2, Check, Clock, XCircle, FileCode2, Save, Undo2, FileText, Library } from "lucide-react";
import type { Protocol, ProtocolRun, ProtocolStatus, ProtocolTrigger, ProtocolDryRun, ProtocolPolicy, ProtocolDefinition, CapabilityTemplate } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useGlobalEvents } from "@/lib/ws";
import { PageTitle, Button, Empty } from "@/components/ui";
import { Button as PButton, Input, Select, Label, Textarea, Spinner, Tag, StateLabel, cn } from "@/components/primitives";
import { Pill, Drawer, ErrorBox, LoadingRows, Expandable, JsonView, AsyncButton, useAsync, useFlash, Segmented, Toggle, fmtDateTime, fmtMs, RiskBadge, PolicyPill } from "@/components/mk2";
import { timeAgo } from "@/lib/format";
import { triggerSummary, STATUS_TONE, validateDefinitionJson, sortProtocols, stepsOf, stepLabel, describeCron, humanMs, applyProtocolStatus } from "@/lib/protocols";

type StatusFilter = "all" | ProtocolStatus;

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
    <div className="mx-auto max-w-5xl min-w-0">
      <PageTitle
        title="Protocols"
        subtitle="Crafted solutions JARVIS proposed or you wrote — reviewed, scheduled, and run."
        action={
          <div className="flex items-center gap-2">
            {flashNode}
            <PButton
              variant="primary"
              size="sm"
              onClick={() => setCreateOpen(true)}
              aria-label="New protocol"
              icon={<Plus size={14} strokeWidth={1.5} aria-hidden />}
            >
              <span className="hidden sm:inline">New protocol</span>
            </PButton>
            <PButton
              variant="ghost"
              size="sm"
              iconOnly
              onClick={() => list.refresh()}
              title="Refresh"
              aria-label="Refresh protocols"
              icon={<RefreshCw size={14} strokeWidth={1.5} aria-hidden />}
            />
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
            { value: "library", label: (<span className="inline-flex items-center gap-1"><Library size={14} strokeWidth={1.5} aria-hidden /> Library</span>) },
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
        <ul className="min-w-0 border-t border-rule">
          {protocols.map((p) => (
            <li key={p.id} className="enter-fade min-w-0 border-b border-rule">
              <ProtocolRow p={p} onOpen={() => setOpenId(p.id)} />
            </li>
          ))}
        </ul>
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
    <button
      type="button"
      onClick={onOpen}
      className="flex min-h-12 w-full min-w-0 items-center gap-3 px-3 py-2 text-left transition-state hover:bg-bg-1"
    >
      <span className="shrink-0 text-fg-3" aria-label={p.kind === "script" ? "Script" : "Toolchain"}>
        {p.kind === "script" ? <FileCode2 size={16} strokeWidth={1.5} aria-hidden /> : <Workflow size={16} strokeWidth={1.5} aria-hidden />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="min-w-0 truncate text-[13px] text-fg">{p.name}</span>
          <Pill tone={STATUS_TONE[p.status]} live={p.status === "active"}>
            {p.status}
          </Pill>
          {p.policy === "auto" && <Tag tone="default">auto</Tag>}
          {p.createdBy === "agent" && <Tag tone="muted">by JARVIS</Tag>}
        </div>
        {p.goal && <div className="mt-0.5 truncate text-[13px] text-fg-2">{p.goal}</div>}
        <div className="mono mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-fg-3">
          <span className="flex items-center gap-1">
            <Clock size={12} strokeWidth={1.5} aria-hidden /> {triggerSummary(p.trigger)}
          </span>
          <span>{p.lastRunAt ? `last run ${timeAgo(p.lastRunAt)}` : "never run"}</span>
          <span>
            {p.runCount} run{p.runCount === 1 ? "" : "s"}
          </span>
        </div>
      </div>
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
            <Tag tone="muted">{p.kind}</Tag>
            <PolicyPill policy={p.policy} />
            <span className="mono text-[11px] text-fg-2">{triggerSummary(p.trigger)}</span>
          </span>
        )
      }
      footer={
        p && (
          <div className="flex flex-wrap items-center gap-2">
            {p.status !== "active" && p.status !== "archived" && (
              <AsyncButton variant="success" size="sm" onClick={() => setStatus("active")} onError={setErr}>
                <Check size={14} strokeWidth={1.5} aria-hidden /> Activate
              </AsyncButton>
            )}
            {p.status === "active" && (
              <AsyncButton variant="ghost" size="sm" onClick={() => setStatus("paused")} onError={setErr}>
                <Pause size={14} strokeWidth={1.5} aria-hidden /> Pause
              </AsyncButton>
            )}
            {p.status !== "archived" && (
              <AsyncButton variant="ghost" size="sm" onClick={() => setStatus("archived")} onError={setErr}>
                <Archive size={14} strokeWidth={1.5} aria-hidden /> Archive
              </AsyncButton>
            )}
            {p.status === "archived" && (
              <AsyncButton variant="ghost" size="sm" onClick={() => setStatus("draft")} onError={setErr}>
                Restore to draft
              </AsyncButton>
            )}
            <AsyncButton size="sm" onClick={runNow} onError={setErr} disabled={p.status === "archived"}>
              <Play size={14} strokeWidth={1.5} aria-hidden /> Run now
            </AsyncButton>
            <AsyncButton variant="ghost" size="sm" onClick={dryRun} onError={setErr}>
              <FlaskConical size={14} strokeWidth={1.5} aria-hidden /> Dry run
            </AsyncButton>
            <AsyncButton variant="danger" size="sm" onClick={remove} onError={setErr} className="ml-auto" title="Delete protocol">
              <Trash2 size={14} strokeWidth={1.5} aria-hidden />
              <span>Delete</span>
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
                  <Label className="mb-1">Goal</Label>
                  <p className="break-words text-[13px] text-fg">{p.goal}</p>
                </div>
              )}
              <dl className="grid min-w-0 grid-cols-1 border-t border-rule sm:grid-cols-2">
                <Fact label="Trigger" value={triggerSummary(p.trigger)} />
                <Fact label="Policy" value={p.policy === "auto" ? "auto — runs auto-policy tools without asking" : "ask — approvals for anything non-read"} />
                <Fact label="Created" value={`${p.createdBy} · ${fmtDateTime(p.createdAt)}`} />
                <Fact label="Runs" value={`${p.runCount}${p.lastRunAt ? ` · last ${timeAgo(p.lastRunAt)}` : ""}`} />
                <Fact label="Run report" value={p.report ? "on — a ≤ 60-word report is delivered after each run" : "off"} />
              </dl>
              {steps.length > 0 && (
                <div>
                  <Label className="mb-1">Steps</Label>
                  <ol className="border-t border-rule">
                    {steps.map((s, i) => (
                      <li key={s.id} className="flex min-w-0 items-start gap-3 border-b border-rule px-1 py-2 text-[13px]">
                        <span className="mono w-6 shrink-0 text-right text-[11px] text-fg-3">{String(i + 1).padStart(2, "0")}</span>
                        <div className="min-w-0 flex-1">
                          <span className="mono break-all text-[11px] text-fg">{stepLabel(s)}</span>
                          <span className="mono ml-2 text-[11px] text-fg-3">id {s.id}</span>
                          {s.note && <div className="text-[13px] text-fg-2">{s.note}</div>}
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
                  <Label className="mb-1">Script</Label>
                  <JsonView value={p.definition.source} maxHeight="max-h-72" />
                </div>
              )}
              {dry && (
                <div>
                  <Label className="mb-1">Dry run — resolved plan</Label>
                  <DryRunView d={dry} />
                </div>
              )}
            </>
          )}

          {tab === "edit" && (
            <div className="flex flex-col gap-3">
              <div>
                <Label htmlFor="proto-edit-name" className="mb-1">Name</Label>
                <Input
                  id="proto-edit-name"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setDirty(true);
                  }}
                />
              </div>
              <div>
                <Label htmlFor="proto-edit-goal" className="mb-1">Goal</Label>
                <Textarea
                  id="proto-edit-goal"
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
              <div className="flex min-w-0 items-center justify-between gap-3 border-y border-rule py-2">
                <div className="min-w-0">
                  <div className="text-[13px] text-fg">Run automatically</div>
                  <div className="text-[11px] text-fg-3">auto: tools with policy auto run unprompted; others still ask. ask: every non-read step asks.</div>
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
                <Label htmlFor="proto-edit-def" className="mb-1">Definition (JSON)</Label>
                <Textarea
                  id="proto-edit-def"
                  rows={14}
                  spellCheck={false}
                  aria-invalid={defErr ? true : undefined}
                  className="mono text-[11px]"
                  value={defText}
                  onChange={(e) => {
                    setDefText(e.target.value);
                    setDirty(true);
                    const v = validateDefinitionJson(e.target.value);
                    setDefErr(v.ok ? null : v.error);
                  }}
                />
                {defErr ? (
                  <div role="alert" className="mono mt-1 text-[11px] text-fg">
                    <span className="text-signal">[FAILED]</span> {defErr}
                  </div>
                ) : (
                  <div className="mt-1 text-[11px] text-fg-3">
                    Templates: <code className="mono">{"{{steps.<id>.output}}"}</code>, <code className="mono">{"{{event.*}}"}</code>, <code className="mono">{"{{now}}"}</code>
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2">
                <AsyncButton onClick={save} disabled={!dirty || !!defErr} onError={setErr}>
                  <Save size={14} strokeWidth={1.5} aria-hidden /> Save changes
                </AsyncButton>
                <Button variant="ghost" onClick={load} disabled={!dirty}>
                  Revert
                </Button>
              </div>
            </div>
          )}

          {tab === "runs" && (
            <div className="flex min-w-0 flex-col border-t border-rule">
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
    <div className="min-w-0 border-b border-rule px-1 py-2 sm:odd:border-r sm:odd:pr-3 sm:even:pl-3">
      <dt className="label text-fg-3">{label}</dt>
      <dd className="break-words text-[13px] text-fg">{value}</dd>
    </div>
  );
}

function DryRunView({ d }: { d: ProtocolDryRun }) {
  if (d.script !== undefined) {
    return (
      <div>
        <div className="mb-1 text-[11px] text-fg-3">Script that would run{d.timeoutMs ? ` (timeout ${fmtMs(d.timeoutMs)})` : ""}:</div>
        <JsonView value={d.script} maxHeight="max-h-72" />
      </div>
    );
  }
  return (
    <ol className="border-t border-rule">
      {(d.steps ?? []).map((s, i) => (
        <li key={s.id} className="min-w-0 border-b border-rule px-1 py-2 text-[13px]">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="mono w-6 shrink-0 text-right text-[11px] text-fg-3">{String(i + 1).padStart(2, "0")}</span>
            <span className="mono min-w-0 break-all text-[11px] text-fg">{s.tool ?? `agent: ${s.agentGoal ?? ""}`}</span>
            {s.risk && <RiskBadge risk={s.risk} />}
            {s.policy && <PolicyPill policy={s.policy} />}
            {s.onError === "continue" && <span className="label text-fg-3">continue on error</span>}
          </div>
          {s.resolvedInput !== undefined && <JsonView value={s.resolvedInput} className="mt-1.5" maxHeight="max-h-40" />}
          {s.undo && (
            <div className="mt-1.5 flex min-w-0 items-start gap-1.5 text-[11px] text-fg-2">
              <Undo2 size={12} strokeWidth={1.5} aria-hidden className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-all">
                undo: <span className="mono text-fg">{s.undo.tool}</span> <span className="mono text-fg-3">{JSON.stringify(s.undo.input)}</span>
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
    <div className={cn("min-w-0 border-b border-rule", r.status === "failed" && "outline outline-1 -outline-offset-1 outline-signal")}>
      <div className="flex min-w-0 items-center gap-2 pr-2">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className="flex min-h-10 min-w-0 flex-1 items-center gap-3 px-3 py-2 text-left transition-state hover:bg-bg-1"
        >
          <StateLabel state={r.status} className="w-24 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] text-fg">
              {r.outputText ? r.outputText.split("\n")[0] : r.error ? r.error : `trigger ${r.trigger}`}
            </div>
            <div className="mono truncate text-[11px] text-fg-3">
              {fmtDateTime(r.startedAt ?? r.createdAt)}
              {dur != null ? ` · ${fmtMs(dur)}` : ""} · {r.trigger} · {r.log?.length ?? 0} log lines
            </div>
          </div>
        </button>
        {live && (
          <PButton
            variant="danger"
            size="sm"
            onClick={onCancel}
            aria-label="Cancel run"
            icon={<XCircle size={14} strokeWidth={1.5} aria-hidden />}
          >
            Cancel
          </PButton>
        )}
      </div>
      {open && (
        <div className="enter-fade flex min-w-0 flex-col gap-3 border-t border-rule px-3 py-3">
          {r.error && (
            <div role="alert" className="flex min-w-0 gap-3 border border-signal px-3 py-2 text-[13px] text-fg">
              <span className="label shrink-0 text-signal">[FAILED]</span>
              <span className="mono min-w-0 whitespace-pre-wrap break-words text-[11px]">{r.error}</span>
            </div>
          )}
          {r.reportText && (
            <div className="min-w-0 border-l-2 border-fg pl-3">
              <div className="label flex items-center gap-1 text-fg-3">
                <FileText size={12} strokeWidth={1.5} aria-hidden /> Report
              </div>
              <p className="mt-0.5 break-words text-[13px] text-fg">{r.reportText}</p>
            </div>
          )}
          {undo.length > 0 && (
            <div className="min-w-0 border border-rule p-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <div className="label flex items-center gap-1 text-fg-2">
                  <Undo2 size={12} strokeWidth={1.5} aria-hidden /> Undo plan · <span className="num">{undo.length}</span> step{undo.length === 1 ? "" : "s"}
                  {pendingUndo === 0 ? " · rolled back" : ""}
                </div>
                {!live && pendingUndo > 0 && (
                  <AsyncButton size="sm" variant="danger" className="ml-auto" onClick={onRollback} onError={setRbErr}>
                    <Undo2 size={14} strokeWidth={1.5} aria-hidden /> Rollback
                  </AsyncButton>
                )}
              </div>
              {rbErr && (
                <div role="alert" className="mono mt-1 text-[11px] text-fg">
                  <span className="text-signal">[FAILED]</span> {rbErr}
                </div>
              )}
              <ol className="mono mt-1 space-y-0.5 text-[11px] text-fg-2">
                {undo.map((u, i) => (
                  <li
                    key={i}
                    className={cn("min-w-0 break-all", u.done && (u.ok ? "text-fg" : "outline outline-1 -outline-offset-1 outline-signal px-1 text-fg"))}
                  >
                    {u.done ? (u.ok ? "[OK]" : "[FAILED]") : "[ ]"} {u.tool} <span className="text-fg-3">[{u.step}]</span>
                    {u.summary ? <span className="text-fg-3"> — {u.summary}</span> : null}
                  </li>
                ))}
              </ol>
            </div>
          )}
          {r.outputText && (
            <div className="min-w-0">
              <div className="label mb-1 text-fg-3">Output</div>
              <pre tabIndex={0} className="mono max-h-48 overflow-auto whitespace-pre-wrap break-words border border-rule bg-bg px-3 py-2 text-[11px] text-fg">{r.outputText}</pre>
            </div>
          )}
          <div className="min-w-0">
            <div className="label mb-1 text-fg-3">Log</div>
            {(r.log ?? []).length === 0 ? (
              <div className="label py-1 text-fg-3">
                {live ? (
                  <span className="flex items-center gap-2">
                    <Spinner label="Waiting for output" /> WAITING FOR OUTPUT
                  </span>
                ) : (
                  "No log entries."
                )}
              </div>
            ) : (
              <div tabIndex={0} aria-label="Run log" className="mono max-h-72 overflow-auto border border-rule bg-bg px-3 py-2 text-[11px] leading-relaxed">
                {r.log.map((l, i) => (
                  <div
                    key={i}
                    className={cn(
                      "flex min-w-0 gap-2",
                      l.level === "error"
                        ? "outline outline-1 -outline-offset-1 outline-signal text-fg"
                        : l.level === "warn"
                          ? "text-fg"
                          : l.level === "debug"
                            ? "text-fg-3"
                            : "text-fg-2",
                    )}
                  >
                    <span className="shrink-0 text-fg-3">{new Date(l.at).toLocaleTimeString([], { hour12: false })}</span>
                    {l.level === "error" && <span className="shrink-0 text-signal">FAILED</span>}
                    {l.level === "warn" && <span className="shrink-0">WARN</span>}
                    {l.step && <span className="shrink-0 text-fg">[{l.step}]</span>}
                    <span className="min-w-0 whitespace-pre-wrap break-words">{l.message}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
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
    <ul className="mb-6 min-w-0 border-t border-rule">
      {templates.map((t) => {
        const values = params[t.id] ?? {};
        const coerce = (key: string, raw: string | undefined, def: unknown): string | number | boolean | undefined => {
          if (raw === undefined || raw === "") return undefined;
          if (typeof def === "number") return Number.isFinite(Number(raw)) ? Number(raw) : raw;
          if (typeof def === "boolean") return raw === "true";
          return raw;
        };
        return (
          <li key={t.id} className="flex min-w-0 flex-col gap-2 border-b border-rule px-3 py-3">
            <div className="flex min-w-0 items-start gap-3">
              <Workflow size={16} strokeWidth={1.5} aria-hidden className="mt-0.5 shrink-0 text-fg-3" />
              <div className="min-w-0 flex-1">
                <div className="break-words text-[13px] font-medium text-fg">{t.name}</div>
                <p className="break-words text-[13px] text-fg-2">{t.goal}</p>
              </div>
              {t.report && <Tag tone="default">report</Tag>}
            </div>
            <div className="mono flex min-w-0 flex-wrap gap-x-3 gap-y-1 pl-7 text-[11px] text-fg-3">
              <span>{trig(t.trigger)}</span>
              <span>policy {t.policy}</span>
              {t.touches.length > 0 && <span>touches {t.touches.join(", ")}</span>}
            </div>
            {t.params.length > 0 && (
              <div className="grid min-w-0 gap-2 pl-7 sm:grid-cols-2">
                {t.params.map((pr) => (
                  <label key={pr.key} className="label flex min-w-0 flex-col gap-1 text-fg-2">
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
            {t.riskSummary && <p className="pl-7 text-[11px] text-fg-3">Risk: {t.riskSummary}</p>}
            <div className="flex justify-end">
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
                <Plus size={14} strokeWidth={1.5} aria-hidden /> Install as draft
              </AsyncButton>
            </div>
          </li>
        );
      })}
    </ul>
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
    <fieldset className="min-w-0 border border-rule p-3">
      <legend className="label px-1 text-fg-2">Trigger</legend>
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
        {value.type === "manual" && <p className="text-[13px] text-fg-3">Runs only when you or JARVIS start it.</p>}
        {value.type === "cron" && (
          <div>
            <Input
              value={value.expr}
              onChange={(e) => onChange({ type: "cron", expr: e.target.value })}
              placeholder="m h dom mon dow"
              aria-label="Cron expression"
              aria-invalid={cronParts === 5 ? undefined : true}
              className="mono"
            />
            <div className={cn("mono mt-1 text-[11px]", cronParts === 5 ? "text-fg-3" : "text-fg")}>
              {cronParts !== 5 && <span className="text-signal">[FAILED] </span>}
              {cronParts === 5 ? cronDesc || "5-field cron in your timezone" : "Needs 5 fields: minute hour day-of-month month day-of-week"}
            </div>
            <div className="mt-1.5 flex flex-wrap gap-1">
              {[
                ["0 8 * * *", "daily 08:00"],
                ["0 9 * * 1-5", "weekdays 09:00"],
                ["*/30 * * * *", "every 30 min"],
                ["0 18 * * 5", "Fridays 18:00"],
              ].map(([x, l]) => (
                <button key={x} type="button" onClick={() => onChange({ type: "cron", expr: x })} className="label border border-rule-strong px-2 py-0.5 text-fg-2 transition-state hover:bg-bg-1 hover:text-fg">
                  {l}
                </button>
              ))}
            </div>
          </div>
        )}
        {value.type === "interval" && (
          <div className="flex items-center gap-2">
            <span className="text-[13px] text-fg-2">Every</span>
            <Input
              type="number"
              min={1}
              aria-label="Interval amount"
              className="mono w-24"
              value={Math.max(1, Math.round(value.everyMs / unitMs))}
              onChange={(e) => onChange({ type: "interval", everyMs: Math.max(60_000, (Number(e.target.value) || 1) * unitMs) })}
            />
            <Select
              aria-label="Interval unit"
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
            <span className="mono text-[11px] text-fg-3">({humanMs(value.everyMs)})</span>
          </div>
        )}
        {value.type === "event" && (
          <div className="flex flex-col gap-2">
            <div>
              <Label htmlFor="trigger-event-type" className="mb-1">Event type</Label>
              <Input id="trigger-event-type" value={value.eventType} onChange={(e) => onChange({ ...value, eventType: e.target.value })} placeholder="gmail.new, job.finished, system.battery_low…" className="mono" />
            </div>
            <div>
              <Label htmlFor="trigger-event-filter" className="mb-1">Filter (JSON, matched against event.data)</Label>
              <EventFilterInput id="trigger-event-filter" value={value.filter} onChange={(f) => onChange({ ...value, filter: f })} />
            </div>
          </div>
        )}
      </div>
    </fieldset>
  );
}

function EventFilterInput({ id, value, onChange }: { id?: string; value?: Record<string, unknown>; onChange: (f: Record<string, unknown> | undefined) => void }) {
  const [text, setText] = useState(value && Object.keys(value).length ? JSON.stringify(value) : "");
  const [bad, setBad] = useState(false);
  return (
    <div>
      <Input
        id={id}
        value={text}
        aria-invalid={bad ? true : undefined}
        className="mono"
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
      {bad && (
        <div role="alert" className="mono mt-1 text-[11px] text-fg">
          <span className="text-signal">[FAILED]</span> Must be a JSON object.
        </div>
      )}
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
          {err ? (
            <span role="alert" className="mono min-w-0 truncate text-[11px] text-fg" title={err}>
              <span className="text-signal">[FAILED]</span> {err}
            </span>
          ) : (
            <span />
          )}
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
          <Label htmlFor="proto-new-name" className="mb-1">Name</Label>
          <Input id="proto-new-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Morning site check" />
        </div>
        <div>
          <Label htmlFor="proto-new-goal" className="mb-1">Goal</Label>
          <Textarea id="proto-new-goal" rows={2} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="What this protocol achieves, in one or two lines." />
        </div>
        <div>
          <Label className="mb-1">Kind</Label>
          <Segmented
            value={kind}
            ariaLabel="Kind"
            onChange={switchKind}
            options={[
              { value: "toolchain", label: "Toolchain (steps)" },
              { value: "script", label: "Script (TypeScript)" },
            ]}
          />
        </div>
        <TriggerEditor value={trigger} onChange={setTrigger} />
        <div className="flex min-w-0 items-center justify-between gap-3 border-y border-rule py-2">
          <div className="min-w-0">
            <div className="text-[13px] text-fg">Run automatically</div>
            <div className="text-[11px] text-fg-3">Off = ask before any non-read step.</div>
          </div>
          <Toggle checked={policy === "auto"} onChange={(v) => setPolicy(v ? "auto" : "ask")} label="Policy auto" />
        </div>
        <div>
          <Label htmlFor="proto-new-def" className="mb-1">Definition (JSON)</Label>
          <Textarea
            id="proto-new-def"
            rows={14}
            spellCheck={false}
            aria-invalid={defErr ? true : undefined}
            className="mono text-[11px]"
            value={defText}
            onChange={(e) => {
              setDefText(e.target.value);
              const v = validateDefinitionJson(e.target.value);
              setDefErr(v.ok ? null : v.error);
            }}
          />
          {defErr && (
            <div role="alert" className="mono mt-1 text-[11px] text-fg">
              <span className="text-signal">[FAILED]</span> {defErr}
            </div>
          )}
        </div>
      </div>
    </Drawer>
  );
}
