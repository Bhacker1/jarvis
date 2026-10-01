"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Activity, Zap, Moon, Settings2, RefreshCw, BellOff, Bell, Radio, AlertTriangle, Sunrise, Plus } from "lucide-react";
import type { Pulse, JarvisEvent, PulseSourceStatus, PulseFeed } from "@jarvis/shared";
import { api, type PulseSettings } from "@/lib/api";
import { useGlobalEvents } from "@/lib/ws";
import { Card, PageTitle, Button, Input, Select, Label, Empty, Textarea } from "@/components/ui";
import { Pill, Drawer, ErrorBox, LoadingRows, SectionTitle, Expandable, JsonView, AsyncButton, useAsync, useFlash, fmtDateTime, Segmented } from "@/components/mk2";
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
const DECISION_TONE = { notified: "indigo", quiet: "zinc", acted: "emerald", error: "red" } as const;
const DECISION_LABEL = { notified: "Notified", quiet: "Quiet", acted: "Acted", error: "Error" } as const;

export default function PulsePage() {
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
    <div className="mx-auto max-w-5xl">
      <PageTitle
        title="Pulse"
        subtitle="What JARVIS noticed, and whether it decided to speak up."
        action={
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={() => setSettingsOpen(true)} title="Pulse settings">
              <Settings2 size={15} className="sm:mr-1" />
              <span className="hidden sm:inline">Settings</span>
            </Button>
            <Button variant="ghost" size="sm" onClick={() => feed.refresh()} title="Refresh">
              <RefreshCw size={15} />
            </Button>
          </div>
        }
      />

      {/* Status strip */}
      <Card className="mb-5 p-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <span className={`grid h-9 w-9 place-items-center rounded-xl ${quiet ? "bg-zinc-500/15 text-zinc-300" : "bg-indigo-500/15 text-indigo-200"}`}>
              {quiet ? <BellOff size={18} /> : <Activity size={18} />}
            </span>
            <div>
              <div className="text-sm font-medium text-white">{quiet ? "Quiet" : "Listening"}</div>
              <div className="text-xs text-zinc-500">
                {quiet && quietUntil
                  ? `until ${fmtDateTime(quietUntil)}`
                  : feed.data?.nextHeartbeatAt
                    ? `next heartbeat ${fmtDateTime(feed.data.nextHeartbeatAt)} · ${sources.filter((s) => s.running).length}/${sources.length} sources`
                    : `${sources.filter((s) => s.running).length}/${sources.length} sources running`}
              </div>
            </div>
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {flashNode}
            <AsyncButton size="sm" onClick={runNow} onError={(m) => flash(m, "err")}>
              <Zap size={14} className="mr-1 inline" /> Run heartbeat now
            </AsyncButton>
            <AsyncButton variant="ghost" size="sm" onClick={() => snooze(60, "for 1 hour")} onError={(m) => flash(m, "err")} title="Snooze 1 hour">
              <Moon size={14} className="mr-1 inline" /> 1h
            </AsyncButton>
            <AsyncButton variant="ghost" size="sm" onClick={() => snooze(minutesUntilMorning(), "until morning")} onError={(m) => flash(m, "err")} title="Snooze until 07:30">
              <Sunrise size={14} className="mr-1 inline" /> Until morning
            </AsyncButton>
          </div>
        </div>
        {triggerNote && <div className="mt-2 text-xs text-indigo-200">{triggerNote}</div>}
      </Card>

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
            <motion.div layout className="flex flex-col gap-2">
              <AnimatePresence initial={false}>
                {pulses.map((p) => (
                  <motion.div key={p.id} layout initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
                    <PulseRow p={p} />
                  </motion.div>
                ))}
              </AnimatePresence>
            </motion.div>
          )}
        </div>

        {/* Right column */}
        <div className="flex flex-col gap-6">
          <div>
            <SectionTitle
              action={
                <button onClick={() => setEventOpen(true)} className="flex items-center gap-1 text-xs text-indigo-300 hover:text-indigo-200" title="Inject a test event">
                  <Plus size={13} /> Inject
                </button>
              }
            >
              Recent events
            </SectionTitle>
            {feed.loading && !feed.data ? (
              <LoadingRows n={3} h="h-12" />
            ) : events.length === 0 ? (
              <Empty>No events yet.</Empty>
            ) : (
              <div className="flex flex-col gap-1.5">
                {events.slice(0, 25).map((e) => (
                  <EventRow key={e.id} e={e} />
                ))}
              </div>
            )}
          </div>

          <div>
            <SectionTitle>Sources</SectionTitle>
            {feed.loading && !feed.data ? (
              <LoadingRows n={3} h="h-10" />
            ) : sources.length === 0 ? (
              <Empty>No event sources are running. Connect Google, Telegram, or enable system monitoring in Connectors.</Empty>
            ) : (
              <Card className="divide-y divide-white/5 p-0">
                {sources.map((s) => (
                  <SourceRow key={s.id} s={s} />
                ))}
              </Card>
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
    <Card className={`p-4 ${silent ? "opacity-80" : ""}`}>
      <div className="flex items-start gap-3">
        <div className="mt-0.5 shrink-0">
          <Pill tone={DECISION_TONE[kind]}>{DECISION_LABEL[kind]}</Pill>
        </div>
        <div className="min-w-0 flex-1">
          <p className={`whitespace-pre-wrap text-sm ${silent ? "text-zinc-400" : "text-zinc-100"}`}>
            {p.text || (silent ? "Stayed quiet." : p.decision)}
          </p>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500">
            <span title={fmtDateTime(p.createdAt)}>{timeAgo(p.createdAt)}</span>
            {p.channel && (
              <span className="flex items-center gap-1">
                <Bell size={11} /> {p.channel}
              </span>
            )}
            {p.decision && p.decision !== DECISION_LABEL[kind].toLowerCase() && <span className="mono">{p.decision}</span>}
            {p.model && <span>{p.model.replace(/^claude-/, "")}</span>}
            <span>
              {p.events.length} event{p.events.length === 1 ? "" : "s"}
            </span>
          </div>
          {p.events.length > 0 && (
            <Expandable summary={`Events (${p.events.length})`} className="mt-2">
              <div className="flex flex-col gap-1.5">
                {p.events.map((e) => (
                  <EventRow key={e.id} e={e} dense />
                ))}
              </div>
            </Expandable>
          )}
        </div>
      </div>
    </Card>
  );
}

function EventRow({ e, dense }: { e: JarvisEvent; dense?: boolean }) {
  const urgencyTone = e.urgency === "high" ? "red" : e.urgency === "low" ? "zinc" : "sky";
  const hasData = e.data && Object.keys(e.data).length > 0;
  return (
    <div className={`rounded-xl border border-white/5 bg-white/[0.02] ${dense ? "px-2.5 py-1.5" : "px-3 py-2"}`}>
      <div className="flex items-start gap-2">
        <Radio size={13} className={`mt-0.5 shrink-0 ${e.handledAt ? "text-zinc-600" : "text-indigo-300"}`} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-xs text-zinc-200">{e.title}</span>
            {e.urgency && e.urgency !== "normal" && <Pill tone={urgencyTone}>{e.urgency}</Pill>}
          </div>
          <div className="mt-0.5 flex flex-wrap gap-x-2 text-[10px] text-zinc-500">
            <span className="mono">{e.type}</span>
            <span>{e.source}</span>
            <span>{timeAgo(e.at)}</span>
            {e.handledAt ? <span>handled</span> : <span className="text-indigo-300/80">pending</span>}
          </div>
          {hasData && !dense && (
            <Expandable summary="data" className="mt-1">
              <JsonView value={e.data} maxHeight="max-h-32" />
            </Expandable>
          )}
        </div>
      </div>
    </div>
  );
}

function SourceRow({ s }: { s: PulseSourceStatus }) {
  return (
    <div className="flex items-center gap-3 px-4 py-2.5">
      <span className={`h-2 w-2 shrink-0 rounded-full ${s.error ? "bg-red-400" : s.running ? "bg-emerald-400" : "bg-zinc-600"}`} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs text-zinc-200">{s.description || s.id}</div>
        <div className="truncate text-[10px] text-zinc-500">
          <span className="mono">{s.id}</span>
          {s.lastEventAt ? ` · last ${timeAgo(s.lastEventAt)}` : ""}
          {s.error ? ` · ${s.error}` : ""}
        </div>
      </div>
      {s.error && <AlertTriangle size={13} className="text-red-300" />}
    </div>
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
          {err ? <span className="truncate text-xs text-red-300">{err}</span> : <span />}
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
                    className={`rounded-lg border px-2.5 py-1 text-xs transition ${on ? "border-indigo-400/40 bg-indigo-500/20 text-indigo-100" : "border-white/10 text-zinc-400 hover:text-zinc-200"}`}
                  >
                    {c}
                  </button>
                );
              })}
            </div>
            <p className="mt-1 text-[11px] text-zinc-500">External channels only deliver once paired on the Connectors page.</p>
          </div>
          <div>
            <Label>Model for pulse turns</Label>
            <Select value={s.model ?? ""} onChange={(e) => setS({ ...s, model: e.target.value || null })}>
              <option value="">Main model (agent.model)</option>
              <option value="claude-haiku-4-5">claude-haiku-4-5 (fast, cheap)</option>
              <option value="claude-sonnet-5-5">claude-sonnet-5-5</option>
              <option value="claude-opus-5-5">claude-opus-5-5</option>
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
          {err ? <span className="truncate text-xs text-red-300">{err}</span> : <span />}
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
