"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Zap, Moon, Settings2, RefreshCw, Bell, Sunrise, Plus } from "lucide-react";
import { DEFAULT_PULSE_MODEL, MODEL_CATALOG, findModel, type Pulse, type JarvisEvent, type PulseSourceStatus, type PulseFeed, type SystemInfo, type Protocol, type Job, type Task } from "@jarvis/shared";
import { api, type PulseSettings } from "@/lib/api";
import { useGlobalEvents } from "@/lib/ws";
import { PageTitle, Button, Input, Select, Label, Empty, Textarea } from "@/components/ui";
import { Tabs, TabPanel, Tag, Row, StateLabel } from "@/components/primitives";
import { useTraceRows, TraceHeader, TraceRowView } from "@/components/shell/TraceRail";
import { applyProtocolStatus } from "@/lib/protocols";
import { Drawer, ErrorBox, LoadingRows, SectionTitle, Expandable, JsonView, AsyncButton, useAsync, useFlash, fmtDateTime, Segmented } from "@/components/mk2";
import { timeAgo } from "@/lib/format";

const CHANNEL_OPTIONS = ["web", "macos-notify", "push", "telegram", "discord", "slack", "imessage", "email", "sms"];

type Filter = "all" | "notified" | "quiet" | "acted" | "error";

function decisionKind(d: string): "notified" | "quiet" | "acted" | "error" {
  const s = d.toLowerCase();
  if (s.includes("error")) return "error";
  if (s.includes("notify") || s.includes("notified")) return "notified";
  if (s.includes("quiet")) return "quiet";
  return "acted";
}
const DECISION_TAG = { notified: "strong", quiet: "muted", acted: "default", error: "fail" } as const;
const DECISION_LABEL = { notified: "Notified", quiet: "Quiet", acted: "Acted", error: "Error" } as const;

function PulseView() {
  const feed = useAsync<PulseFeed>(() => api.pulseFeed(60), []);
  const [filter, setFilter] = useState<Filter>("all");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [eventOpen, setEventOpen] = useState(false);
  const [triggerNote, setTriggerNote] = useState<string | null>(null);
  const { flash, node: flashNode } = useFlash();

  // Live: new pulses/events arrive on the global stream.
  useGlobalEvents(["pulse", "event"], (e) => {
    if (e.kind === "pulse" && e.data && typeof e.data === "object" && "id" in e.data) {
      const p = e.data as Pulse;
      feed.setData((prev) => {
        if (!prev) return prev;
        if (prev.pulses.some((x) => x.id === p.id)) return { ...prev, pulses: prev.pulses.map((x) => (x.id === p.id ? p : x)) };
        return { ...prev, pulses: [p, ...prev.pulses].slice(0, 100) };
      });
      setTriggerNote(null);
    } else if (e.kind === "event" && e.data && typeof e.data === "object" && "id" in e.data) {
      const ev = e.data as JarvisEvent;
      feed.setData((prev) => {
        if (!prev) return prev;
        const events = prev.events ?? [];
        if (events.some((x) => x.id === ev.id)) return prev;
        return { ...prev, events: [ev, ...events].slice(0, 100) };
      });
    } else {
      feed.refresh();
    }
  });

  const pulses = useMemo(() => {
    const list = feed.data?.pulses ?? [];
    if (filter === "all") return list;
    return list.filter((p) => decisionKind(p.decision) === filter);
  }, [feed.data, filter]);

  const events = feed.data?.events ?? feed.data?.pendingEvents ?? [];
  const sources = feed.data?.sources ?? [];
  const quietUntil = feed.data?.quietUntil ?? null;
  const quiet = feed.data?.quiet || (quietUntil != null && quietUntil > Date.now());

  async function runNow() {
    const r = await api.triggerPulse();
    setTriggerNote(r.pulseId ? `Heartbeat queued (${r.pulseId.slice(0, 8)}) — result will appear below.` : "Heartbeat queued — result will appear below.");
    setTimeout(() => feed.refresh(), 4000);
  }

  async function snooze(minutes: number, label: string) {
    const r = await api.snoozePulse(minutes);
    flash(`Quiet ${label} (until ${fmtDateTime(r.quietUntil)})`);
    feed.refresh();
  }

  function minutesUntilMorning(): number {
    const now = new Date();
    const m = new Date(now);
    m.setHours(7, 30, 0, 0);
    if (m <= now) m.setDate(m.getDate() + 1);
    return Math.max(1, Math.round((m.getTime() - now.getTime()) / 60_000));
  }

  return (
    <div>
      {/* Status strip */}
      <div className="mb-6 flex min-w-0 flex-wrap items-center gap-3 border-y border-rule py-2">
        <div className="flex min-w-0 items-center gap-3">
          <Tag tone={quiet ? "muted" : "strong"}>{quiet ? "Quiet" : "Listening"}</Tag>
          <span className="mono min-w-0 truncate text-[11px] text-fg-3">
            {quiet && quietUntil
              ? `until ${fmtDateTime(quietUntil)}`
              : feed.data?.nextHeartbeatAt
                ? `next heartbeat ${fmtDateTime(feed.data.nextHeartbeatAt)} · ${sources.filter((s) => s.running).length}/${sources.length} sources`
                : `${sources.filter((s) => s.running).length}/${sources.length} sources running`}
          </span>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {flashNode}
          <AsyncButton size="sm" onClick={runNow} onError={(m) => flash(m, "err")}>
            <Zap size={16} strokeWidth={1.5} aria-hidden /> Run heartbeat now
          </AsyncButton>
          <AsyncButton variant="ghost" size="sm" onClick={() => snooze(60, "for 1 hour")} onError={(m) => flash(m, "err")} title="Snooze 1 hour" aria-label="Snooze 1 hour">
            <Moon size={16} strokeWidth={1.5} aria-hidden /> 1h
          </AsyncButton>
          <AsyncButton variant="ghost" size="sm" onClick={() => snooze(minutesUntilMorning(), "until morning")} onError={(m) => flash(m, "err")} title="Snooze until 07:30">
            <Sunrise size={16} strokeWidth={1.5} aria-hidden /> Until morning
          </AsyncButton>
          <Button variant="ghost" size="sm" onClick={() => setSettingsOpen(true)} title="Pulse settings">
            <Settings2 size={16} strokeWidth={1.5} aria-hidden /> Settings
          </Button>
          <Button variant="ghost" size="sm" onClick={() => feed.refresh()} title="Refresh pulse feed" aria-label="Refresh pulse feed">
            <RefreshCw size={16} strokeWidth={1.5} aria-hidden />
          </Button>
        </div>
        {triggerNote && <div className="mono w-full text-[11px] text-fg-2">{triggerNote}</div>}
      </div>

      {feed.error && (
        <div className="mb-4">
          <ErrorBox onRetry={() => feed.refresh(false)}>Could not load the pulse feed: {feed.error}</ErrorBox>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        {/* Pulses */}
        <div className="lg:col-span-2">
          <SectionTitle
            action={
              <Segmented<Filter>
                size="sm"
                value={filter}
                onChange={setFilter}
                ariaLabel="Filter pulses"
                options={[
                  { value: "all", label: "All" },
                  { value: "notified", label: "Notified" },
                  { value: "acted", label: "Acted" },
                  { value: "quiet", label: "Quiet" },
                  { value: "error", label: "Errors" },
                ]}
              />
            }
          >
            Pulses
          </SectionTitle>
          {feed.loading && !feed.data ? (
            <LoadingRows n={4} />
          ) : pulses.length === 0 ? (
            <Empty>
              {filter === "all" ? (
                <>
                  No pulses yet. JARVIS runs a heartbeat every {feed.data ? "few" : ""} minutes and records every decision here — including the quiet ones.
                </>
              ) : (
                "Nothing matches this filter."
              )}
            </Empty>
          ) : (
            <ul className="flex flex-col border-t border-rule">
              {pulses.map((p) => (
                <PulseRow key={p.id} p={p} />
              ))}
            </ul>
          )}
        </div>

        {/* Right column */}
        <div className="flex flex-col gap-6">
          <div>
            <SectionTitle
              action={
                <Button variant="ghost" size="sm" onClick={() => setEventOpen(true)} title="Inject a test event">
                  <Plus size={16} strokeWidth={1.5} aria-hidden /> Inject
                </Button>
              }
            >
              Recent events
            </SectionTitle>
            {feed.loading && !feed.data ? (
              <LoadingRows n={3} h="h-12" />
            ) : events.length === 0 ? (
              <Empty>No events yet.</Empty>
            ) : (
              <ul className="flex flex-col border-t border-rule">
                {events.slice(0, 25).map((e) => (
                  <EventRow key={e.id} e={e} />
                ))}
              </ul>
            )}
          </div>

          <div>
            <SectionTitle>Sources</SectionTitle>
            {feed.loading && !feed.data ? (
              <LoadingRows n={3} h="h-10" />
            ) : sources.length === 0 ? (
              <Empty>No event sources are running. Connect Google, Telegram, or enable system monitoring in Connectors.</Empty>
            ) : (
              <ul className="flex flex-col border-t border-rule">
                {sources.map((s) => (
                  <SourceRow key={s.id} s={s} />
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      <PulseSettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onSaved={() => {
          feed.refresh();
          flash("Pulse settings saved");
        }}
      />
      <InjectEventDrawer
        open={eventOpen}
        onClose={() => setEventOpen(false)}
        onInjected={() => {
          feed.refresh();
          flash("Event injected");
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------

function PulseRow({ p }: { p: Pulse }) {
  const kind = decisionKind(p.decision);
  const silent = kind === "quiet";
  return (
    <li className={`flex min-w-0 items-start gap-3 border-b border-rule px-3 py-3 ${kind === "error" ? "outline outline-1 -outline-offset-1 outline-signal" : ""}`}>
      <div className="w-[88px] shrink-0 pt-px">
        <Tag tone={DECISION_TAG[kind]}>{DECISION_LABEL[kind]}</Tag>
      </div>
      <div className="min-w-0 flex-1">
        <p className={`whitespace-pre-wrap break-words text-[13px] ${silent ? "text-fg-2" : "text-fg"}`}>{p.text || (silent ? "Stayed quiet." : p.decision)}</p>
        <div className="mono mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg-3">
          <span title={fmtDateTime(p.createdAt)}>{timeAgo(p.createdAt)}</span>
          {p.channel && (
            <span className="flex items-center gap-1">
              <Bell size={16} strokeWidth={1.5} aria-hidden /> {p.channel}
            </span>
          )}
          {p.decision && p.decision !== DECISION_LABEL[kind].toLowerCase() && <span>{p.decision}</span>}
          {p.model && <span>{p.model.replace(/^claude-/, "")}</span>}
          <span>
            {p.events.length} event{p.events.length === 1 ? "" : "s"}
          </span>
        </div>
        {p.events.length > 0 && (
          <Expandable summary={`Events (${p.events.length})`} className="mt-2">
            <ul className="flex flex-col border-t border-rule">
              {p.events.map((e) => (
                <EventRow key={e.id} e={e} dense />
              ))}
            </ul>
          </Expandable>
        )}
      </div>
    </li>
  );
}

function EventRow({ e, dense }: { e: JarvisEvent; dense?: boolean }) {
  const hasData = e.data && Object.keys(e.data).length > 0;
  return (
    <li className={`min-w-0 border-b border-rule ${dense ? "px-2 py-1.5" : "px-3 py-2"}`}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 truncate text-[13px] text-fg">{e.title}</span>
        {e.urgency && e.urgency !== "normal" && <Tag tone={e.urgency === "high" ? "strong" : "muted"}>{e.urgency}</Tag>}
      </div>
      <div className="mono mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-fg-3">
        <span>{e.type}</span>
        <span>{e.source}</span>
        <span>{timeAgo(e.at)}</span>
        {e.handledAt ? <span>handled</span> : <span className="text-fg-2">[PENDING]</span>}
      </div>
      {hasData && !dense && (
        <Expandable summary="data" className="mt-1">
          <JsonView value={e.data} maxHeight="max-h-32" />
        </Expandable>
      )}
    </li>
  );
}

function SourceRow({ s }: { s: PulseSourceStatus }) {
  return (
    <li className={`flex min-w-0 items-center gap-3 border-b border-rule px-3 py-2 ${s.error ? "outline outline-1 -outline-offset-1 outline-signal" : ""}`}>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] text-fg">{s.description || s.id}</div>
        <div className="mono truncate text-[11px] text-fg-3">
          {s.id}
          {s.lastEventAt ? ` · last ${timeAgo(s.lastEventAt)}` : ""}
          {s.error ? ` · ${s.error}` : ""}
        </div>
      </div>
      <Tag tone={s.error ? "fail" : s.running ? "default" : "muted"}>{s.error ? "Failed" : s.running ? "Running" : "Stopped"}</Tag>
    </li>
  );
}

// ---------------------------------------------------------------------------

function PulseSettingsDrawer({ open, onClose, onSaved }: { open: boolean; onClose: () => void; onSaved: () => void }) {
  const [s, setS] = useState<PulseSettings | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setS(await api.pulseSettings());
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    if (open) load();
  }, [open, load]);

  async function save() {
    if (!s) return;
    const body: Partial<PulseSettings> = {
      intervalMin: Math.max(1, Math.min(1440, Math.round(Number(s.intervalMin) || 30))),
      debounceSec: Math.max(0, Math.min(600, Math.round(Number(s.debounceSec) || 0))),
      quietStart: s.quietStart,
      quietEnd: s.quietEnd,
      channels: s.channels,
      model: s.model || null,
    };
    if (!/^\d{2}:\d{2}$/.test(body.quietStart!) || !/^\d{2}:\d{2}$/.test(body.quietEnd!)) {
      throw new Error("Quiet hours must be HH:MM");
    }
    setS(await api.updatePulseSettings(body));
    onSaved();
    onClose();
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Pulse settings"
      subtitle="How often JARVIS checks in, and when it must stay silent."
      footer={
        <div className="flex items-center justify-between gap-2">
          {err ? <span className="mono truncate text-[11px] text-fg"><span className="text-signal">[FAILED]</span> {err}</span> : <span />}
          <div className="flex gap-2">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <AsyncButton onClick={save} disabled={!s} onError={setErr}>
              Save
            </AsyncButton>
          </div>
        </div>
      }
    >
      {loading && !s ? (
        <LoadingRows n={4} h="h-12" />
      ) : !s ? (
        err ? (
          <ErrorBox onRetry={load}>{err}</ErrorBox>
        ) : null
      ) : (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label>Heartbeat interval (min)</Label>
              <Input type="number" min={1} max={1440} value={s.intervalMin} onChange={(e) => setS({ ...s, intervalMin: Number(e.target.value) })} />
            </div>
            <div>
              <Label>Debounce (sec)</Label>
              <Input type="number" min={0} max={600} value={s.debounceSec} onChange={(e) => setS({ ...s, debounceSec: Number(e.target.value) })} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label>Quiet from</Label>
              <Input type="time" value={s.quietStart} onChange={(e) => setS({ ...s, quietStart: e.target.value })} />
            </div>
            <div>
              <Label>Quiet until</Label>
              <Input type="time" value={s.quietEnd} onChange={(e) => setS({ ...s, quietEnd: e.target.value })} />
            </div>
          </div>
          <div>
            <Label>Notify on</Label>
            <div className="flex flex-wrap gap-1.5">
              {Array.from(new Set([...CHANNEL_OPTIONS, ...s.channels])).map((c) => {
                const on = s.channels.includes(c);
                return (
                  <button
                    key={c}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setS({ ...s, channels: on ? s.channels.filter((x) => x !== c) : [...s.channels, c] })}
                    className={`label h-6 border px-2 transition-state ${on ? "border-fg bg-fg text-bg" : "border-rule-strong text-fg-2 hover:bg-bg-1 hover:text-fg"}`}
                  >
                    {c}
                  </button>
                );
              })}
            </div>
            <p className="mono mt-1 text-[11px] text-fg-3">External channels only deliver once paired on the Connectors page.</p>
          </div>
          <div>
            <Label>Model for pulse turns</Label>
            <Select value={s.model ?? ""} onChange={(e) => setS({ ...s, model: e.target.value || null })}>
              <option value="">Default ({findModel(DEFAULT_PULSE_MODEL)?.label ?? DEFAULT_PULSE_MODEL})</option>
              {MODEL_CATALOG.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.id}
                  {m.tier === "fast" ? " (fast, cheap)" : m.id === DEFAULT_PULSE_MODEL ? " (default)" : ""}
                </option>
              ))}
            </Select>
          </div>
        </div>
      )}
    </Drawer>
  );
}

function InjectEventDrawer({ open, onClose, onInjected }: { open: boolean; onClose: () => void; onInjected: () => void }) {
  const [type, setType] = useState("test.manual");
  const [title, setTitle] = useState("Manual test event");
  const [urgency, setUrgency] = useState<"low" | "normal" | "high">("normal");
  const [data, setData] = useState("{}");
  const [err, setErr] = useState<string | null>(null);

  async function inject() {
    let parsed: Record<string, unknown> | undefined;
    if (data.trim()) {
      try {
        parsed = JSON.parse(data);
      } catch (e) {
        throw new Error(`data must be JSON: ${(e as Error).message}`);
      }
    }
    await api.injectPulseEvent({ type: type.trim(), title: title.trim(), urgency, data: parsed });
    onInjected();
    onClose();
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Inject an event"
      subtitle="Push a synthetic event onto the bus to see how JARVIS reacts."
      footer={
        <div className="flex items-center justify-between gap-2">
          {err ? <span className="mono truncate text-[11px] text-fg"><span className="text-signal">[FAILED]</span> {err}</span> : <span />}
          <AsyncButton onClick={inject} onError={setErr} disabled={!type.trim() || !title.trim()}>
            Inject
          </AsyncButton>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        <div>
          <Label>Type (dot.namespaced)</Label>
          <Input value={type} onChange={(e) => setType(e.target.value)} placeholder="calendar.upcoming" />
        </div>
        <div>
          <Label>Title</Label>
          <Input value={title} onChange={(e) => setTitle(e.target.value)} />
        </div>
        <div>
          <Label>Urgency</Label>
          <Segmented
            value={urgency}
            onChange={setUrgency}
            options={[
              { value: "low", label: "low" },
              { value: "normal", label: "normal" },
              { value: "high", label: "high" },
            ]}
          />
        </div>
        <div>
          <Label>Data (JSON)</Label>
          <Textarea rows={5} className="mono text-xs" value={data} onChange={(e) => setData(e.target.value)} />
        </div>
      </div>
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// /activity = summary strip (old dashboard) + Pulse + full-page trace log
// ---------------------------------------------------------------------------

type ActivityTab = "pulse" | "trace";

export default function ActivityPage() {
  const [tab, setTab] = useState<ActivityTab>("pulse");
  return (
    <div className="mx-auto max-w-6xl">
      <PageTitle title="Activity" subtitle="What JARVIS noticed, what it did, and every tool call it made." />
      <SummaryStrip />
      <Tabs<ActivityTab>
        className="mb-4"
        value={tab}
        onChange={setTab}
        ariaLabel="Activity views"
        idPrefix="activity"
        panelId="activity-panel"
        options={[
          { value: "pulse", label: "Pulse" },
          { value: "trace", label: "Trace" },
        ]}
      />
      <TabPanel id="activity-panel" labelledBy={`activity-tab-${tab}`}>
        {tab === "pulse" ? <PulseView /> : <TraceLog />}
      </TabPanel>
    </div>
  );
}

/** Dense one-line state of things (formerly the dashboard stat cards). */
function SummaryStrip() {
  const [sys, setSys] = useState<SystemInfo | null>(null);
  const [protocols, setProtocols] = useState<Protocol[] | null>(null);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [jobs, setJobs] = useState<Job[] | null>(null);

  const refresh = useCallback(() => {
    api.system().then(setSys).catch(() => {});
    api.protocols().then(setProtocols).catch(() => setProtocols((p) => p ?? []));
    api.tasks().then(setTasks).catch(() => setTasks((t) => t ?? []));
    api.jobs().then(setJobs).catch(() => setJobs((j) => j ?? []));
  }, []);
  useEffect(() => refresh(), [refresh]);

  useGlobalEvents(["approval", "protocol_status", "protocol_run", "job_created", "job_status", "connector_status"], (e) => {
    if (e.kind === "protocol_status") {
      const next = applyProtocolStatus(protocols, e.data);
      if (next) setProtocols(next);
      else api.protocols().then(setProtocols).catch(() => {});
      return;
    }
    if (e.kind === "job_created" || e.kind === "job_status") {
      api.jobs().then(setJobs).catch(() => {});
      api.tasks().then(setTasks).catch(() => {});
    }
    api.system().then(setSys).catch(() => {});
  });

  const pending = sys?.pendingApprovals ?? 0;
  const activeProtocols = protocols?.filter((p) => p.status === "active").length;
  const drafts = protocols?.filter((p) => p.status === "draft").length ?? 0;
  const openTasks = tasks?.filter((t) => t.status !== "done").length;
  const activeJobs = jobs?.filter((j) => ["running", "queued", "needs_input"].includes(j.status)).length;
  const provider = sys?.provider;

  const cells: { label: string; value: string; href: string; hot?: boolean; sub?: string }[] = [
    { label: "Approvals", value: sys ? String(pending) : "—", href: "/", hot: pending > 0 },
    { label: "Connectors", value: sys?.connectorsTotal != null ? `${sys.connectorsReady ?? 0}/${sys.connectorsTotal}` : "—", href: "/connectors" },
    { label: "Protocols", value: activeProtocols != null ? String(activeProtocols) : "—", href: "/protocols", sub: drafts ? `${drafts} draft${drafts === 1 ? "" : "s"}` : undefined },
    { label: "Open tasks", value: openTasks != null ? String(openTasks) : "—", href: "/tasks" },
    { label: "Jobs", value: activeJobs != null ? String(activeJobs) : "—", href: "/code", sub: jobs ? `${jobs.length} total` : undefined },
    { label: "Free mem", value: sys ? `${(sys.freeMemBytes / 1e9).toFixed(1)}GB` : "—", href: "/settings/#agent" },
  ];

  return (
    <section aria-label="Summary" className="mb-6 border-y border-rule">
      <ul className="grid grid-cols-2 gap-px bg-rule sm:grid-cols-3 lg:grid-cols-6">
        {cells.map((c) => (
          <li key={c.label} className="min-w-0 bg-bg">
            <Link href={c.href} className="block min-w-0 px-3 py-2 transition-state hover:bg-bg-1">
              <div className="label truncate text-fg-3">{c.label}</div>
              <div className={`num truncate text-[20px] font-semibold leading-[1.35] ${c.hot ? "text-signal" : "text-fg"}`}>{c.value}</div>
              {c.sub && <div className="mono truncate text-[11px] text-fg-3">{c.sub}</div>}
            </Link>
          </li>
        ))}
      </ul>
      <div className="flex min-w-0 items-center gap-3 border-t border-rule px-3 py-1.5">
        <span className="label shrink-0 text-fg-3">Provider</span>
        {provider ? (
          provider.ready ? (
            <span className="mono min-w-0 truncate text-[11px] text-fg-2">
              {provider.label}
              {provider.model ? ` · ${provider.model.replace(/^claude-/, "")}` : ""}
            </span>
          ) : (
            <>
              <StateLabel state="error" detail={provider.detail ?? undefined} />
              <span className="min-w-0 truncate text-[13px] text-fg">{provider.detail ?? "Add an Anthropic API key or sign in to the Claude CLI."}</span>
              <Link href="/settings/#agent" className="label ml-auto shrink-0 text-fg underline underline-offset-2 hover:text-signal">
                Settings
              </Link>
            </>
          )
        ) : (
          <span className="mono text-[11px] text-fg-3">{sys ? "Mark I only" : "connecting…"}</span>
        )}
      </div>
    </section>
  );
}

/** Full-page tool-call log: the trace rail's rows, unabbreviated on sm+. */
function TraceLog() {
  const { rows, error, load, loaded } = useTraceRows(true, 500);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const shown = useMemo(() => [...rows].reverse().filter((r) => !errorsOnly || r.status === "FAIL" || r.status === "DENY"), [rows, errorsOnly]);
  return (
    <section aria-label="Tool calls">
      <SectionTitle
        action={
          <div className="flex items-center gap-2">
            <Segmented<"all" | "errors">
              size="sm"
              ariaLabel="Filter tool calls"
              value={errorsOnly ? "errors" : "all"}
              onChange={(v) => setErrorsOnly(v === "errors")}
              options={[
                { value: "all", label: "All" },
                { value: "errors", label: "Failed" },
              ]}
            />
            <Button variant="ghost" size="sm" onClick={load} title="Refresh tool calls" aria-label="Refresh tool calls">
              <RefreshCw size={16} strokeWidth={1.5} aria-hidden />
            </Button>
          </div>
        }
      >
        Tool calls · newest first · {shown.length}
      </SectionTitle>
      {error && (
        <div className="mb-3">
          <ErrorBox onRetry={load}>Could not load tool calls: {error}</ErrorBox>
        </div>
      )}
      {!loaded && !error ? (
        <LoadingRows n={6} h="h-6" />
      ) : shown.length === 0 ? (
        <Empty>{errorsOnly ? "No failed tool calls." : "No tool calls yet."}</Empty>
      ) : (
        <div className="border-t border-rule">
          <TraceHeader wide />
          <ol className="mono text-[11px]">
            {shown.map((r) => (
              <TraceRowView key={r.key} r={r} wide open={expanded === r.key} onToggle={() => setExpanded(expanded === r.key ? null : r.key)} />
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}
