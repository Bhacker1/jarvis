"use client";
import { useEffect, useId, useMemo, useState } from "react";
import {
  Plug,
  Search,
  RefreshCw,
  Cpu,
  Apple,
  Globe,
  Database,
  Code2,
  Mail,
  MessageCircle,
  ClipboardList,
  Home,
  Music,
  HeartPulse,
  Briefcase,
  Layers,
  FlaskConical,
  Save,
  Trash2,
  Check,
  Plus,
  Send,
  KeyRound,
  Eye,
  EyeOff,
  Server,
  ExternalLink,
  Laptop,
} from "lucide-react";
import type { ConnectorInfoFull, ConnectorCategory, ConnectorRequirement, ChannelInfoFull, McpServerInfo, McpTestResult, SelfTestResult, PolicyDecision, NodeInfo, NodeTokenInfo, MintNodeTokenResponse } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useGlobalEvents } from "@/lib/ws";
import { Empty, cn } from "@/components/ui";
import { StatePill, Drawer, ErrorBox, LoadingRows, SectionTitle, Toggle, AsyncButton, useAsync, useFlash, RiskBadge, Expandable, fmtMs, Segmented, CopyButton, Notice } from "@/components/mk2";
import { Button, Input, Label, Row, Tag, Tabs } from "@/components/primitives";
import { timeAgo } from "@/lib/format";
import { SystemHeader, SystemPanel, ResultLine, Chip } from "@/app/system/SystemTabs";

type Icon = React.ComponentType<{ size?: number; strokeWidth?: number; className?: string; "aria-hidden"?: boolean }>;

const CATEGORY_META: Record<ConnectorCategory, { label: string; icon: Icon }> = {
  system: { label: "System", icon: Cpu },
  apple: { label: "Apple", icon: Apple },
  web: { label: "Web", icon: Globe },
  data: { label: "Data", icon: Database },
  dev: { label: "Dev", icon: Code2 },
  google: { label: "Google", icon: Mail },
  comms: { label: "Comms", icon: MessageCircle },
  productivity: { label: "Productivity", icon: ClipboardList },
  home: { label: "Home", icon: Home },
  media: { label: "Media", icon: Music },
  health: { label: "Health", icon: HeartPulse },
  business: { label: "Business", icon: Briefcase },
  meta: { label: "Meta", icon: Layers },
};
const CATEGORY_ORDER = Object.keys(CATEGORY_META) as ConnectorCategory[];

type Section = "connectors" | "channels" | "mcp" | "nodes";

export default function ConnectorsPage() {
  const [section, setSection] = useState<Section>("connectors");
  const { flash, node: flashNode } = useFlash();

  return (
    <div className="mx-auto min-w-0 max-w-6xl">
      <SystemHeader tab="connectors" onLocalChange={(t) => t === "connectors"} action={flashNode} />
      <SystemPanel tab="connectors">
        <div className="mb-4 min-w-0">
          <Segmented<Section>
            value={section}
            onChange={setSection}
            ariaLabel="Connector section"
            options={[
              { value: "connectors", label: "Connectors" },
              { value: "channels", label: "Channels" },
              { value: "mcp", label: "MCP servers" },
              { value: "nodes", label: "Nodes" },
            ]}
          />
        </div>
        {section === "connectors" && <ConnectorsSection flash={flash} />}
        {section === "channels" && <ChannelsSection flash={flash} />}
        {section === "mcp" && <McpSection flash={flash} />}
        {section === "nodes" && <NodesSection flash={flash} />}
      </SystemPanel>
    </div>
  );
}

type Flash = (text: string, tone?: "ok" | "err") => void;

// ===========================================================================
// Connectors
// ===========================================================================

function ConnectorsSection({ flash }: { flash: Flash }) {
  const list = useAsync(() => api.connectors(), []);
  const [cat, setCat] = useState<ConnectorCategory | "all">("all");
  const [q, setQ] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);

  useGlobalEvents(["connector_status"], (e) => {
    // Daemon payload: `{ connectorId, state, detail, missing, ...extra }` (connectors/index.ts broadcastStatus).
    const d = e.data as { connectorId?: string; id?: string; state?: ConnectorInfoFull["state"]; detail?: string; missing?: string[] } | undefined;
    const id = d?.connectorId ?? d?.id;
    const known = !!id && !!list.data?.connectors.some((c) => c.id === id);
    if (!id || !d?.state || !known) {
      list.refresh();
      return;
    }
    const patch = { state: d.state, detail: d.detail, missing: d.missing };
    list.setData((prev) =>
      prev
        ? { connectors: prev.connectors.map((c) => (c.id === id ? { ...c, ...patch, status: { ...c.status, ...patch } } : c)) }
        : prev,
    );
  });

  const connectors = list.data?.connectors ?? [];
  const categories = useMemo(() => {
    const m = new Map<ConnectorCategory, { count: number; ready: number }>();
    for (const c of connectors) {
      const cur = m.get(c.category) ?? { count: 0, ready: 0 };
      cur.count++;
      if ((c.state ?? c.status?.state) === "ready") cur.ready++;
      m.set(c.category, cur);
    }
    return CATEGORY_ORDER.filter((k) => m.has(k)).map((k) => ({ id: k, ...m.get(k)! }));
  }, [connectors]);

  const filtered = useMemo(() => {
    let l = connectors;
    if (cat !== "all") l = l.filter((c) => c.category === cat);
    if (q.trim()) {
      const s = q.toLowerCase();
      l = l.filter((c) => c.name.toLowerCase().includes(s) || c.id.includes(s) || c.description.toLowerCase().includes(s) || (c.tools ?? []).some((t) => t.name.includes(s)));
    }
    const order: Record<string, number> = { ready: 0, needs_setup: 1, error: 2, unavailable: 3 };
    return [...l].sort((a, b) => (order[stateOf(a)] ?? 9) - (order[stateOf(b)] ?? 9) || a.name.localeCompare(b.name));
  }, [connectors, cat, q]);

  const readyTotal = connectors.filter((c) => stateOf(c) === "ready").length;
  const open = openId ? connectors.find((c) => c.id === openId) ?? null : null;

  return (
    <div className="min-w-0">
      <div className="mb-3 flex min-w-0 flex-col gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <span aria-hidden className="pointer-events-none absolute inset-y-0 left-2.5 flex items-center text-fg-3">
              <Search size={16} strokeWidth={1.5} aria-hidden />
            </span>
            <Input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search connectors or tools…" className="pl-8" aria-label="Search connectors or tools" />
          </div>
          <span className="label num hidden shrink-0 text-fg-3 sm:inline">
            {readyTotal}/{connectors.length} ready
          </span>
          <Button variant="ghost" iconOnly aria-label="Refresh connectors" title="Refresh" onClick={() => list.refresh()} icon={<RefreshCw size={16} strokeWidth={1.5} aria-hidden />} />
        </div>
        <div className="-mx-4 min-w-0 overflow-x-auto px-4 py-0.5 md:-mx-1 md:px-1">
          <div role="group" aria-label="Filter by category" className="flex w-max border border-rule-strong">
            <CatTab active={cat === "all"} onClick={() => setCat("all")} label="All" count={connectors.length} ready={readyTotal} />
            {categories.map((c) => (
              <CatTab key={c.id} active={cat === c.id} onClick={() => setCat(c.id)} label={CATEGORY_META[c.id].label} icon={CATEGORY_META[c.id].icon} count={c.count} ready={c.ready} />
            ))}
          </div>
        </div>
      </div>

      {list.error && (
        <div className="mb-3">
          <ErrorBox onRetry={() => list.refresh(false)}>{list.error}</ErrorBox>
        </div>
      )}

      {list.loading && !list.data ? (
        <LoadingRows n={6} h="h-10" />
      ) : filtered.length === 0 ? (
        <Empty>{connectors.length === 0 ? "No connectors registered. Is the daemon running Mark II?" : "Nothing matches."}</Empty>
      ) : (
        <div className="min-w-0 border-t border-rule-strong">
          <div aria-hidden className="label flex h-8 min-w-0 items-center gap-3 border-b border-rule-strong px-3 text-fg-3">
            <span className="w-4 shrink-0" />
            <span className="min-w-0 flex-1">Connector</span>
            <span className="hidden w-56 shrink-0 md:block">Tools</span>
            <span className="w-28 shrink-0 sm:w-32">State</span>
            <span className="w-10 shrink-0 text-right">Trust</span>
          </div>
          <ul aria-label="Connectors">
            {filtered.map((c) => (
              <ConnectorRow
                key={c.id}
                c={c}
                onOpen={() => setOpenId(c.id)}
                onTrust={async (v) => {
                  list.setData((prev) => (prev ? { connectors: prev.connectors.map((x) => (x.id === c.id ? { ...x, trusted: v } : x)) } : prev));
                  try {
                    const r = await api.trustConnector(c.id, v);
                    list.setData((prev) => (prev ? { connectors: prev.connectors.map((x) => (x.id === c.id ? r : x)) } : prev));
                  } catch (e) {
                    list.setData((prev) => (prev ? { connectors: prev.connectors.map((x) => (x.id === c.id ? { ...x, trusted: !v } : x)) } : prev));
                    flash((e as Error).message, "err");
                  }
                }}
              />
            ))}
          </ul>
        </div>
      )}

      <ConnectorDrawer
        c={open}
        onClose={() => setOpenId(null)}
        onUpdated={(r) => {
          list.setData((prev) => (prev ? { connectors: prev.connectors.map((x) => (x.id === r.id ? r : x)) } : prev));
        }}
        flash={flash}
      />
    </div>
  );
}

/** `node_<name>_<connectorId>` → `<name>` for connectors a Mac node lent to this hub (nodes/registry.ts). */
function nodeNameOf(connectorId: string): string | null {
  const m = /^node_([a-z0-9-]+)_/.exec(connectorId);
  return m ? m[1]! : null;
}

function stateOf(c: ConnectorInfoFull | ChannelInfoFull): string {
  return (c as { state?: string }).state ?? c.status?.state ?? "unavailable";
}
function detailOf(c: ConnectorInfoFull | ChannelInfoFull): string | undefined {
  return (c as { detail?: string }).detail ?? c.status?.detail;
}

function CatTab({ active, onClick, label, icon: Icon, count, ready }: { active: boolean; onClick: () => void; label: string; icon?: Icon; count: number; ready: number }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "label relative flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap border-r border-rule-strong px-2.5 transition-state last:border-r-0",
        active ? "bg-bg-1 text-fg" : "text-fg-3 hover:bg-bg-1 hover:text-fg",
      )}
    >
      {Icon && <Icon size={14} strokeWidth={1.5} aria-hidden />}
      {label}
      <span className={cn("num", ready === count ? "text-fg-2" : "text-fg-3")}>
        {ready}/{count}
      </span>
      {active && <span aria-hidden className="absolute inset-x-0 bottom-0 h-0.5 bg-fg" />}
    </button>
  );
}

/** One ruled row per connector: open (name/description/meta/state) + trust switch. */
function ConnectorRow({ c, onOpen, onTrust }: { c: ConnectorInfoFull; onOpen: () => void; onTrust: (v: boolean) => void }) {
  const Icon = CATEGORY_META[c.category]?.icon ?? Plug;
  const state = stateOf(c);
  const detail = detailOf(c);
  const toolCount = c.toolCount ?? c.tools?.length ?? 0;
  const via = nodeNameOf(c.id);
  const meta = (
    <>
      <Tag tone="muted" bare>
        {toolCount} tool{toolCount === 1 ? "" : "s"}
      </Tag>
      {c.eventSources?.length > 0 && (
        <Tag tone="muted" bare>
          {c.eventSources.filter((s) => s.running).length}/{c.eventSources.length} sources
        </Tag>
      )}
      {c.host && <Tag bare>host</Tag>}
      {via && <Tag bare>via {via}</Tag>}
    </>
  );
  return (
    <Row as="li" fail={state === "error"} className="py-1">
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-center gap-3 self-stretch py-1 text-left">
        <Icon size={16} strokeWidth={1.5} aria-hidden className={cn("shrink-0", state === "ready" ? "text-fg" : "text-fg-3")} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium text-fg">{c.name}</span>
          <span className="block truncate text-[11px] text-fg-3" title={c.description}>
            {c.description}
          </span>
          {detail && state !== "ready" && (
            <span className="block truncate text-[11px] text-fg-2" title={detail}>
              {detail}
            </span>
          )}
          <span className="mt-0.5 flex min-w-0 flex-wrap gap-x-2 md:hidden">{meta}</span>
        </span>
        <span className="hidden w-56 shrink-0 flex-wrap items-center gap-x-2 md:flex">{meta}</span>
        <span className="flex w-28 shrink-0 sm:w-32">
          <StatePill state={state} detail={detail} />
        </span>
      </button>
      <span className="flex w-10 shrink-0 justify-end">
        <Toggle size="sm" checked={c.trusted} onChange={onTrust} label={`Trust ${c.name}`} />
      </span>
    </Row>
  );
}

// ---------------------------------------------------------------------------

function RequirementsForm({
  requirements,
  values,
  setValues,
}: {
  requirements: ConnectorRequirement[];
  values: Record<string, string>;
  setValues: (v: Record<string, string>) => void;
}) {
  const [reveal, setReveal] = useState<Record<string, boolean>>({});
  const [replacing, setReplacing] = useState<Record<string, boolean>>({});
  const uid = useId();
  if (requirements.length === 0) return <p className="text-[13px] text-fg-3">Nothing to configure.</p>;
  return (
    <div className="flex min-w-0 flex-col">
      {requirements.map((r) => {
        const isSecret = r.kind === "secret";
        const configured = !!r.configured;
        const statusKind = r.kind === "oauth" || r.kind === "permission" || r.kind === "binary";
        const editing = !isSecret || !configured || replacing[r.key];
        const id = `${uid}-${r.key}`;
        return (
          <div key={r.key} className="flex min-w-0 flex-col gap-1.5 border-b border-rule py-3 first:pt-0">
            <div className="flex min-w-0 items-center justify-between gap-2">
              <Label htmlFor={!statusKind && editing ? id : undefined} className="min-w-0 truncate text-fg">
                {r.label}
                {r.optional && <span className="ml-1 text-fg-3">(optional)</span>}
              </Label>
              <span className="label flex shrink-0 items-center gap-1 text-fg-3">
                {isSecret && <KeyRound size={12} strokeWidth={1.5} aria-hidden />}
                {r.kind}
              </span>
            </div>
            {statusKind ? (
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                <Tag tone={configured ? "default" : "strong"}>
                  {configured ? "Configured" : r.kind === "oauth" ? "Not connected" : r.kind === "permission" ? "Permission not granted" : "Not found"}
                </Tag>
                {r.kind === "oauth" && r.key.startsWith("google") && (
                  <a href="/oauth/google/start" target="_blank" rel="noreferrer" className="label inline-flex items-center gap-1 text-fg underline underline-offset-2 transition-state hover:text-signal">
                    Connect Google <ExternalLink size={12} strokeWidth={1.5} aria-hidden />
                  </a>
                )}
                {r.help && <p className="w-full text-[11px] text-fg-3">{r.help}</p>}
              </div>
            ) : editing ? (
              <div className="flex min-w-0 items-center gap-2">
                <Input
                  id={id}
                  type={isSecret && !reveal[r.key] ? "password" : "text"}
                  autoComplete="off"
                  value={values[r.key] ?? ""}
                  placeholder={r.placeholder ?? (isSecret ? "paste value" : "")}
                  onChange={(e) => setValues({ ...values, [r.key]: e.target.value })}
                />
                {isSecret && (
                  <Button
                    variant="ghost"
                    iconOnly
                    aria-label={reveal[r.key] ? `Hide ${r.label}` : `Show ${r.label}`}
                    aria-pressed={!!reveal[r.key]}
                    onClick={() => setReveal({ ...reveal, [r.key]: !reveal[r.key] })}
                    icon={reveal[r.key] ? <EyeOff size={16} strokeWidth={1.5} aria-hidden /> : <Eye size={16} strokeWidth={1.5} aria-hidden />}
                  />
                )}
                {isSecret && configured && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      const v = { ...values };
                      delete v[r.key];
                      setValues(v);
                      setReplacing({ ...replacing, [r.key]: false });
                    }}
                  >
                    Keep
                  </Button>
                )}
              </div>
            ) : (
              <div className="flex min-w-0 items-center gap-2">
                <div className="mono h-8 min-w-0 flex-1 truncate border border-rule px-2.5 leading-8 tracking-widest text-fg-3">
                  <span aria-hidden>••••••••</span>
                  <span className="sr-only">Stored value hidden</span>
                </div>
                <Button variant="secondary" size="sm" onClick={() => setReplacing({ ...replacing, [r.key]: true })}>
                  Replace
                </Button>
                <Button variant={values[r.key] === "" ? "danger" : "ghost"} size="sm" title="Clear the stored value" onClick={() => setValues({ ...values, [r.key]: "" })}>
                  {values[r.key] === "" ? "Will clear" : "Clear"}
                </Button>
              </div>
            )}
            {r.help && editing && !statusKind && <p className="text-[11px] text-fg-3">{r.help}</p>}
          </div>
        );
      })}
    </div>
  );
}

function ConnectorDrawer({ c, onClose, onUpdated, flash }: { c: ConnectorInfoFull | null; onClose: () => void; onUpdated: (c: ConnectorInfoFull) => void; flash: Flash }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [test, setTest] = useState<SelfTestResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tools, setTools] = useState<ConnectorInfoFull["tools"]>(undefined);
  const [full, setFull] = useState<ConnectorInfoFull | null>(null);

  // Fetch the detail row (tools may be omitted in the list).
  useEffect(() => {
    setValues({});
    setTest(null);
    setErr(null);
    setFull(null);
    setTools(c?.tools);
    if (!c) return;
    let alive = true;
    api
      .connector(c.id)
      .then((r) => {
        if (!alive) return;
        setFull(r);
        setTools(r.tools);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [c?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const cur = full ?? c;
  const hasChanges = Object.keys(values).length > 0;

  async function save() {
    if (!cur) return;
    const r = await api.setupConnector(cur.id, values);
    setFull(r);
    setTools(r.tools);
    setValues({});
    onUpdated(r);
    flash(`${r.name} saved — ${stateOf(r)}`);
  }
  async function runTest() {
    if (!cur) return;
    setTest(null);
    const r = await api.testConnector(cur.id);
    setTest(r);
  }
  async function refresh() {
    if (!cur) return;
    const r = await api.refreshConnector(cur.id);
    setFull(r);
    setTools(r.tools);
    onUpdated(r);
    flash("Refreshed");
  }
  async function setPolicy(name: string, policy: PolicyDecision | null) {
    const prev = tools;
    setTools((t) => t?.map((x) => (x.name === name ? { ...x, policy: policy ?? x.policy, policyOverridden: policy !== null } : x)));
    try {
      const row = await api.setToolPolicy(name, policy);
      // Connector rows show the *effective* decision (trust + allowlist aware); the PUT response's
      // `policy` is only the configured value, so prefer `effectivePolicy` and derive overridden from `override`.
      const overridden = row.override !== undefined ? row.override !== null : row.policyOverridden ?? policy !== null;
      setTools((t) => t?.map((x) => (x.name === name ? { ...x, policy: row.effectivePolicy ?? row.policy ?? x.policy, policyOverridden: overridden } : x)));
    } catch (e) {
      setTools(prev);
      flash((e as Error).message, "err");
    }
  }

  const Icon = cur ? CATEGORY_META[cur.category]?.icon ?? Plug : Plug;

  return (
    <Drawer
      open={!!c}
      onClose={onClose}
      wide
      title={
        cur && (
          <span className="flex min-w-0 items-center gap-2">
            <Icon size={16} strokeWidth={1.5} aria-hidden className="shrink-0 text-fg-2" />
            <span className="truncate">{cur.name}</span>
          </span>
        )
      }
      subtitle={
        cur && (
          <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <StatePill state={stateOf(cur)} />
            <span className="mono text-[11px] text-fg-3">{cur.id}</span>
            <span className="label text-fg-3">{CATEGORY_META[cur.category]?.label}</span>
          </span>
        )
      }
      footer={
        cur && (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {err && (
              <div className="w-full">
                <ErrorBox>{err}</ErrorBox>
              </div>
            )}
            <AsyncButton onClick={save} disabled={!hasChanges} onError={setErr}>
              <Save size={16} strokeWidth={1.5} aria-hidden /> Save
            </AsyncButton>
            <AsyncButton variant="ghost" onClick={runTest} onError={setErr}>
              <FlaskConical size={16} strokeWidth={1.5} aria-hidden /> Test
            </AsyncButton>
            <AsyncButton variant="ghost" onClick={refresh} onError={setErr} title="Re-check status and re-register tools">
              <RefreshCw size={16} strokeWidth={1.5} aria-hidden /> Refresh
            </AsyncButton>
            {test && (
              <ResultLine ok={test.ok} className="w-full">
                {test.detail}
                {test.durationMs != null ? ` (${fmtMs(test.durationMs)})` : ""}
              </ResultLine>
            )}
          </div>
        )
      }
    >
      {cur && (
        <div className="flex min-w-0 flex-col gap-6">
          <p className="text-[13px] text-fg-2">{cur.description}</p>
          {detailOf(cur) && (
            <div
              className={cn(
                "min-w-0 break-words px-3 py-2 text-[13px]",
                stateOf(cur) === "error" ? "border border-signal text-fg" : cn("border-l-2 bg-bg-1", stateOf(cur) === "ready" ? "border-rule-strong text-fg-2" : "border-fg text-fg"),
              )}
            >
              {stateOf(cur) === "error" && <span className="label mr-2 text-signal">[FAILED]</span>}
              {detailOf(cur)}
              {cur.missing && cur.missing.length > 0 && (
                <div className="mt-1 text-fg-2">
                  Missing: <span className="mono text-[11px]">{cur.missing.join(", ")}</span>
                </div>
              )}
            </div>
          )}

          <section className="min-w-0">
            <SectionTitle>Setup</SectionTitle>
            <RequirementsForm requirements={cur.requirements} values={values} setValues={setValues} />
          </section>

          {cur.eventSources && cur.eventSources.length > 0 && (
            <section className="min-w-0">
              <SectionTitle>Event sources</SectionTitle>
              <ul className="min-w-0">
                {cur.eventSources.map((s) => (
                  <li key={s.id} className="flex min-h-8 min-w-0 items-center gap-3 border-b border-rule text-[13px]">
                    <Tag tone={s.running ? "strong" : "muted"} className="w-12">
                      {s.running ? "on" : "off"}
                    </Tag>
                    <span className="mono shrink-0 text-[11px] text-fg">{s.id}</span>
                    <span className="min-w-0 flex-1 truncate text-fg-3" title={s.description}>
                      {s.description}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="min-w-0">
            <SectionTitle>Tools &amp; policy</SectionTitle>
            <p className="-mt-1 mb-2 text-[11px] text-fg-3">
              {cur.trusted ? "Trusted" : "Untrusted"} · defaults: read/write auto, send/destructive/shell ask
            </p>
            {tools === undefined ? (
              <LoadingRows n={3} h="h-10" />
            ) : tools.length === 0 ? (
              <p className="text-[13px] text-fg-3">No tools registered{stateOf(cur) !== "ready" ? " — finish setup first." : "."}</p>
            ) : (
              <div className="min-w-0 overflow-x-auto">
                <table className="w-full min-w-[480px] border-collapse text-[13px]">
                  <caption className="sr-only">Tools and policy for {cur.name}</caption>
                  <thead>
                    <tr className="border-b border-rule-strong">
                      <th scope="col" className="label h-8 px-2 text-left font-normal text-fg-3">
                        Tool
                      </th>
                      <th scope="col" className="label h-8 w-28 px-2 text-left font-normal text-fg-3">
                        Risk
                      </th>
                      <th scope="col" className="label h-8 w-44 px-2 text-right font-normal text-fg-3">
                        Policy
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {tools.map((t) => (
                      <tr key={t.name} className="border-b border-rule align-top">
                        <td className="min-w-0 px-2 py-2">
                          <div className="mono break-all text-[11px] text-fg">{t.name}</div>
                          <div className="line-clamp-2 text-[11px] text-fg-3">{t.description}</div>
                          {t.hidden && (
                            <Tag tone="muted" className="mt-0.5">
                              hidden from agent
                            </Tag>
                          )}
                        </td>
                        <td className="px-2 py-2">
                          <RiskBadge risk={t.risk} />
                        </td>
                        <td className="px-2 py-2 text-right">
                          <PolicyPicker name={t.name} value={t.policy} overridden={!!t.policyOverridden} onChange={(p) => setPolicy(t.name, p)} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
    </Drawer>
  );
}

const POLICIES: PolicyDecision[] = ["auto", "ask", "deny"];

/** auto / ask / deny segmented radio group (arrow keys move), plus a reset link when overridden. */
function PolicyPicker({ name, value, overridden, onChange }: { name: string; value: PolicyDecision; overridden: boolean; onChange: (p: PolicyDecision | null) => void }) {
  return (
    <div className="inline-flex flex-col items-end gap-1">
      <Tabs<PolicyDecision> variant="segmented" size="sm" ariaLabel={`Policy for ${name}`} value={value} onChange={(p) => onChange(p)} options={POLICIES.map((p) => ({ value: p, label: p }))} />
      {overridden && (
        <button type="button" onClick={() => onChange(null)} className="label text-fg-3 underline-offset-2 transition-state hover:text-fg hover:underline">
          Reset to default
        </button>
      )}
    </div>
  );
}

// ===========================================================================
// Channels
// ===========================================================================

function ChannelsSection({ flash }: { flash: Flash }) {
  const list = useAsync(() => api.channels(), []);
  const [openId, setOpenId] = useState<string | null>(null);

  useGlobalEvents(["channel_pairing", "connector_status"], () => list.refresh());

  const channels = list.data ?? [];
  const open = openId ? channels.find((c) => c.id === openId) ?? null : null;

  return (
    <div className="min-w-0">
      {list.error && (
        <div className="mb-3">
          <ErrorBox onRetry={() => list.refresh(false)}>{list.error}</ErrorBox>
        </div>
      )}
      {list.loading && !list.data ? (
        <LoadingRows n={4} h="h-14" />
      ) : channels.length === 0 ? (
        <Empty>No channels reported by the daemon.</Empty>
      ) : (
        <ul aria-label="Channels" className="min-w-0 border-t border-rule-strong">
          {channels.map((ch) => (
            <ChannelRow key={ch.id} ch={ch} onOpen={() => setOpenId(ch.id)} onChanged={() => list.refresh()} flash={flash} />
          ))}
        </ul>
      )}
      <ChannelDrawer ch={open} onClose={() => setOpenId(null)} onChanged={() => list.refresh()} flash={flash} />
    </div>
  );
}

function ChannelRow({ ch, onOpen, onChanged, flash }: { ch: ChannelInfoFull; onOpen: () => void; onChanged: () => void; flash: Flash }) {
  const state = stateOf(ch);
  const pending = ch.pending ?? [];
  const allow = ch.allowlistEntries ?? (ch.allowlist ?? []).map((t) => ({ target: t }));
  return (
    <li className={cn("min-w-0 border-b border-rule px-3 py-2.5", state === "error" && "outline outline-1 -outline-offset-1 outline-signal")}>
      <div className="flex min-w-0 items-start gap-3">
        <MessageCircle size={16} strokeWidth={1.5} aria-hidden className={cn("mt-0.5 shrink-0", state === "ready" ? "text-fg" : "text-fg-3")} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-[13px] font-medium text-fg">{ch.name}</span>
            <StatePill state={state} detail={detailOf(ch)} />
            {ch.running && <Tag tone="strong">running</Tag>}
          </div>
          <div className="mt-0.5 text-[11px] text-fg-3">
            {ch.capabilities.inbound ? "two-way" : "notify only"} · {ch.capabilities.markdown} markdown · {ch.capabilities.maxLength.toLocaleString()} chars
            {ch.capabilities.images ? " · images" : ""}
          </div>
          {detailOf(ch) && state !== "ready" && <div className="mt-0.5 break-words text-[11px] text-fg-2">{detailOf(ch)}</div>}
          <div className="mt-0.5 truncate text-[11px] text-fg-3">
            {allow.length} allowlisted{allow.length ? `: ${allow.slice(0, 2).map((a) => a.name ?? a.target).join(", ")}${allow.length > 2 ? "…" : ""}` : ""}
          </div>
        </div>
        <Button variant="secondary" size="sm" onClick={onOpen} aria-label={`Manage ${ch.name}`}>
          Manage
        </Button>
      </div>

      {pending.length > 0 && (
        <div className="ml-7 mt-2 min-w-0 border-l-2 border-signal pl-3">
          <div className="label mb-1 text-signal">[Pairing requests]</div>
          <ul className="min-w-0">
            {pending.map((p) => (
              <li key={p.code} className="flex min-h-8 min-w-0 items-center gap-2 text-[13px]">
                <span className="mono shrink-0 text-[11px] text-fg">{p.code}</span>
                <span className="min-w-0 flex-1 truncate text-fg-2">
                  {p.name ?? p.target} <span className="text-fg-3">· {timeAgo(p.ts)}</span>
                </span>
                <AsyncButton
                  size="sm"
                  variant="primary"
                  onClick={async () => {
                    await api.confirmPairing(ch.id, p.code, p.name);
                    flash(`Paired ${p.name ?? p.target}`);
                    onChanged();
                  }}
                  onError={(m) => flash(m, "err")}
                >
                  <Check size={14} strokeWidth={1.5} aria-hidden /> Confirm
                </AsyncButton>
              </li>
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}

function ChannelDrawer({ ch, onClose, onChanged, flash }: { ch: ChannelInfoFull | null; onClose: () => void; onChanged: () => void; flash: Flash }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [code, setCode] = useState("");
  const [testText, setTestText] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [testRes, setTestRes] = useState<string | null>(null);
  const codeId = useId();
  const testId = useId();

  useEffect(() => {
    setValues({});
    setCode("");
    setErr(null);
    setTestRes(null);
  }, [ch?.id]);

  if (!ch) return <Drawer open={false} onClose={onClose} title="">{null}</Drawer>;
  const allow = ch.allowlistEntries ?? (ch.allowlist ?? []).map((t) => ({ target: t }));
  const pending = ch.pending ?? [];

  return (
    <Drawer
      open={!!ch}
      onClose={onClose}
      title={ch.name}
      subtitle={
        <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <StatePill state={stateOf(ch)} /> <span className="mono text-[11px] text-fg-3">{ch.id}</span>
        </span>
      }
      footer={
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {err && (
            <div className="w-full">
              <ErrorBox>{err}</ErrorBox>
            </div>
          )}
          <AsyncButton
            onClick={async () => {
              await api.setupChannel(ch.id, values);
              setValues({});
              flash("Channel saved");
              onChanged();
            }}
            disabled={Object.keys(values).length === 0}
            onError={setErr}
          >
            <Save size={16} strokeWidth={1.5} aria-hidden /> Save
          </AsyncButton>
          <AsyncButton
            variant="ghost"
            onClick={async () => {
              setTestRes(null);
              const r = await api.testChannel(ch.id, testText.trim() || undefined);
              setTestRes(`${r.ok ? "✓" : "✗"} ${r.detail}`);
            }}
            onError={setErr}
          >
            <Send size={16} strokeWidth={1.5} aria-hidden /> Test message
          </AsyncButton>
          {testRes && (
            <ResultLine ok={testRes.startsWith("✓")} className="w-full">
              {testRes.slice(2)}
            </ResultLine>
          )}
        </div>
      }
    >
      <div className="flex min-w-0 flex-col gap-6">
        {detailOf(ch) && <p className="break-words text-[13px] text-fg-2">{detailOf(ch)}</p>}
        <section className="min-w-0">
          <SectionTitle>Setup</SectionTitle>
          <RequirementsForm requirements={ch.requirements} values={values} setValues={setValues} />
        </section>

        {ch.capabilities.inbound && (
          <section className="min-w-0">
            <SectionTitle>Pairing</SectionTitle>
            <p className="mb-2 text-[11px] text-fg-3">Unknown senders who message the bot get a 6-digit code. Confirm it here to allowlist them.</p>
            {pending.length > 0 && (
              <ul className="mb-3 min-w-0 border-l-2 border-signal pl-3">
                {pending.map((p) => (
                  <li key={p.code} className="flex min-h-8 min-w-0 items-center gap-2 border-b border-rule text-[13px] last:border-b-0">
                    <span className="mono shrink-0 text-[11px] text-fg">{p.code}</span>
                    <span className="min-w-0 flex-1 truncate text-fg-2">{p.name ?? p.target}</span>
                    <span className="shrink-0 text-[11px] text-fg-3">{timeAgo(p.ts)}</span>
                    <AsyncButton
                      size="sm"
                      variant="primary"
                      onClick={async () => {
                        await api.confirmPairing(ch.id, p.code, p.name);
                        flash("Paired");
                        onChanged();
                      }}
                      onError={setErr}
                    >
                      Confirm
                    </AsyncButton>
                  </li>
                ))}
              </ul>
            )}
            <Label htmlFor={codeId} className="mb-1">
              Pairing code
            </Label>
            <div className="flex min-w-0 items-center gap-2">
              <Input id={codeId} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="Enter a 6-digit code" inputMode="numeric" className="mono" />
              <AsyncButton
                onClick={async () => {
                  const r = await api.confirmPairing(ch.id, code);
                  setCode("");
                  flash(`Paired ${r.name ?? r.target}`);
                  onChanged();
                }}
                disabled={code.length !== 6}
                onError={setErr}
              >
                Confirm
              </AsyncButton>
            </div>
          </section>
        )}

        <section className="min-w-0">
          <SectionTitle>Allowlist ({allow.length})</SectionTitle>
          {allow.length === 0 ? (
            <p className="text-[13px] text-fg-3">Nobody yet.</p>
          ) : (
            <ul className="min-w-0">
              {allow.map((a) => (
                <li key={a.target} className="flex min-h-10 min-w-0 items-center gap-2 border-b border-rule text-[13px]">
                  <span className="min-w-0 flex-1 truncate text-fg">
                    {a.name ?? a.target}
                    {a.name && <span className="mono ml-2 text-[11px] text-fg-3">{a.target}</span>}
                  </span>
                  <AsyncButton
                    size="sm"
                    variant="danger"
                    onClick={async () => {
                      if (!confirm(`Revoke ${a.name ?? a.target}?`)) return;
                      await api.revokePairing(ch.id, a.target);
                      flash("Revoked");
                      onChanged();
                    }}
                    onError={setErr}
                  >
                    <Trash2 size={14} strokeWidth={1.5} aria-hidden /> Revoke
                  </AsyncButton>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="min-w-0">
          <SectionTitle>Test</SectionTitle>
          <Label htmlFor={testId} className="mb-1">
            Message text
          </Label>
          <Input id={testId} value={testText} onChange={(e) => setTestText(e.target.value)} placeholder="Optional message text (default: a short hello)" />
        </section>
      </div>
    </Drawer>
  );
}

// ===========================================================================
// MCP servers
// ===========================================================================

// ===========================================================================
// Nodes (Macs lending their tools to this hub — CLOUD-SPEC "Node protocol")
// ===========================================================================

function NodesSection({ flash }: { flash: Flash }) {
  const list = useAsync(() => api.nodes(), []);
  const [minted, setMinted] = useState<MintNodeTokenResponse | null>(null);

  useGlobalEvents(["node", "connector_status"], () => list.refresh());

  const nodes = list.data?.nodes ?? [];
  const tokens = list.data?.tokens ?? [];
  const online = nodes.filter((n) => n.online).length;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <Notice>
        A <b>node</b> is a Mac running this same daemon with <span className="mono">JARVIS_MODE=node</span>. It connects <i>out</i> to this hub and lends its Mac-only tools
        (iMessage, Apple apps, screenshots, local shell/files, Shortcuts…). When the Mac is off those connectors report <i>unavailable — &lt;mac&gt; offline</i> and JARVIS
        uses hub-side alternatives. Hub policy, approvals and audit apply to lent tools exactly as to local ones.
      </Notice>

      {list.error && <ErrorBox onRetry={() => list.refresh(false)}>{list.error}</ErrorBox>}

      <section className="min-w-0">
        <SectionTitle
          action={
            <span className="label num shrink-0 text-fg-3">
              {online}/{nodes.length} online
            </span>
          }
        >
          Connected Macs
        </SectionTitle>
        {list.loading && !list.data ? (
          <LoadingRows n={2} h="h-14" />
        ) : nodes.length === 0 ? (
          <Empty>No Mac has connected yet. Mint a token below and run the install command on the Mac.</Empty>
        ) : (
          <ul aria-label="Connected Macs" className="min-w-0">
            {nodes.map((n) => (
              <NodeRow key={n.name} n={n} />
            ))}
          </ul>
        )}
      </section>

      <section className="min-w-0">
        <SectionTitle>Node tokens</SectionTitle>
        <MintTokenPanel
          tokens={tokens}
          minted={minted}
          onMinted={(m) => {
            setMinted(m);
            flash(`Token "${m.tokenInfo.name}" minted — copy it now, it is shown once`);
            list.refresh();
          }}
          onRevoked={(t) => {
            if (minted?.tokenInfo.id === t.id) setMinted(null);
            flash(`Token "${t.name}" revoked`);
            list.refresh();
          }}
          flash={flash}
        />
      </section>
    </div>
  );
}

function NodeRow({ n }: { n: NodeInfo }) {
  const ready = n.connectors.filter((c) => c.state === "ready").length;
  return (
    <li className="min-w-0 border-b border-rule px-3 py-2.5">
      <div className="flex min-w-0 items-start gap-3">
        <Laptop size={16} strokeWidth={1.5} aria-hidden className={cn("mt-0.5 shrink-0", n.online ? "text-fg" : "text-fg-3")} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <span className="mono text-[13px] font-medium text-fg">{n.name}</span>
            {n.online ? <Tag tone="strong">online</Tag> : <Tag tone="muted">offline</Tag>}
            {n.platform && <Tag tone="muted">{n.platform}</Tag>}
            {n.version && <Tag tone="muted">v{n.version}</Tag>}
          </div>
          <div className="mt-0.5 text-[11px] text-fg-3">
            {n.online ? (
              <>
                {n.tools.length} tool{n.tools.length === 1 ? "" : "s"} lent · {ready}/{n.connectors.length} connectors ready · {n.channels.length} channel{n.channels.length === 1 ? "" : "s"}
                {n.connectedAt ? ` · connected ${timeAgo(n.connectedAt)}` : ""}
              </>
            ) : (
              <>
                {n.connectors.length} connector{n.connectors.length === 1 ? "" : "s"} unavailable — {n.name} offline{n.lastSeen ? ` · last seen ${timeAgo(n.lastSeen)}` : ""}
              </>
            )}
            {n.tokenName ? ` · token “${n.tokenName}”` : ""}
          </div>

          {n.connectors.length > 0 && (
            <ul aria-label={`Connectors lent by ${n.name}`} className="mt-2 flex min-w-0 flex-wrap gap-x-3 gap-y-1">
              {n.connectors.map((c) => (
                <li key={c.hubId} title={`${c.hubId}${c.detail ? ` — ${c.detail}` : ""}`} className="inline-flex min-w-0 items-center gap-1.5 text-[11px] text-fg-2">
                  <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0", c.state === "ready" ? "bg-fg" : c.state === "unavailable" ? "bg-rule-strong" : "bg-fg-3")} />
                  <span className="truncate">{c.name}</span>
                  <span className="num text-fg-3">{c.toolCount}</span>
                  {c.state !== "ready" && <span className="label text-fg-3">{c.state}</span>}
                </li>
              ))}
            </ul>
          )}

          {n.online && n.tools.length > 0 && (
            <Expandable summary={`Tools lent (${n.tools.length})`} className="mt-2">
              <div className="flex min-w-0 flex-wrap gap-1">
                {n.tools.map((t) => (
                  <Chip key={t} strong={t.endsWith(`__${n.name}`)} title={t.endsWith(`__${n.name}`) ? "Mac variant of a hub tool with the same name" : undefined}>
                    {t}
                  </Chip>
                ))}
              </div>
            </Expandable>
          )}
          {n.channels.length > 0 && (
            <div className="mt-2 text-[11px] text-fg-3">Channels: {n.channels.map((c) => (c.hubId === c.id ? c.name : `${c.name} (as ${c.hubId})`)).join(", ")}</div>
          )}
        </div>
      </div>
    </li>
  );
}

function MintTokenPanel({ tokens, minted, onMinted, onRevoked, flash }: { tokens: NodeTokenInfo[]; minted: MintNodeTokenResponse | null; onMinted: (m: MintNodeTokenResponse) => void; onRevoked: (t: NodeTokenInfo) => void; flash: Flash }) {
  const [name, setName] = useState("macbook");
  const [err, setErr] = useState<string | null>(null);
  const valid = /^[a-z][a-z0-9_-]{0,31}$/.test(name);
  const nameId = useId();

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1">
          <Label htmlFor={nameId} className="mb-1">
            Node name (lowercase, becomes JARVIS_NODE_NAME)
          </Label>
          <Input id={nameId} value={name} onChange={(e) => setName(e.target.value.trim().toLowerCase())} placeholder="macbook" className="mono" aria-invalid={!valid && !!name ? true : undefined} aria-describedby={!valid && name ? `${nameId}-hint` : undefined} />
        </div>
        <AsyncButton
          disabled={!valid}
          onClick={async () => {
            setErr(null);
            const m = await api.mintNodeToken(name);
            onMinted(m);
          }}
          onError={(m) => setErr(m)}
        >
          <KeyRound size={16} strokeWidth={1.5} aria-hidden /> Mint token
        </AsyncButton>
      </div>
      {!valid && name && (
        <p id={`${nameId}-hint`} className="text-[11px] text-fg">
          Use lowercase letters, digits, _ and -; start with a letter; up to 32 chars.
        </p>
      )}
      {err && <ErrorBox>{err}</ErrorBox>}

      {minted && (
        <div className="min-w-0 border border-signal p-3">
          <div className="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-2">
            <span className="label min-w-0 text-signal">Run this on the Mac “{minted.tokenInfo.name}” — shown once</span>
            <CopyButton text={minted.install} label="Copy command" />
          </div>
          <pre className="mono overflow-x-auto whitespace-pre-wrap break-all bg-bg-1 p-2.5 text-[11px] leading-relaxed text-fg">{minted.install}</pre>
          <div className="mt-2 text-[11px] text-fg-3">
            From a clone of the JARVIS repo on that Mac. It writes <span className="mono">~/Library/LaunchAgents/com.jarvis.node.plist</span> (KeepAlive, RunAtLoad) so the node connects to{" "}
            <span className="mono">{minted.hubUrl}</span> whenever the Mac is awake. Remove with <span className="mono">bash scripts/uninstall-node-launchd.sh</span>. The token is stored only as a hash
            here; if you lose it, revoke and mint again.
          </div>
        </div>
      )}

      {tokens.length === 0 ? (
        <p className="text-[13px] text-fg-3">No node tokens yet.</p>
      ) : (
        <ul aria-label="Node tokens" className="min-w-0 border-t border-rule">
          {tokens.map((t) => (
            <li key={t.id} className="flex min-h-10 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-rule py-1.5 text-[13px]">
              <KeyRound size={14} strokeWidth={1.5} aria-hidden className="shrink-0 text-fg-3" />
              <span className="mono text-[13px] text-fg">{t.name}</span>
              {t.online ? <Tag tone="strong">in use</Tag> : <Tag tone="muted">idle</Tag>}
              <span className="min-w-0 flex-1 truncate text-[11px] text-fg-3">
                minted {timeAgo(t.createdAt)}
                {t.lastUsedAt ? ` · last used ${timeAgo(t.lastUsedAt)}` : " · never used"}
              </span>
              <AsyncButton
                size="sm"
                variant="danger"
                onClick={async () => {
                  await api.revokeNodeToken(t.id);
                  onRevoked(t);
                }}
                onError={(m) => flash(m, "err")}
                title={t.online ? "Revoke and disconnect the Mac using it" : "Revoke"}
              >
                <Trash2 size={14} strokeWidth={1.5} aria-hidden /> Revoke
              </AsyncButton>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function McpSection({ flash }: { flash: Flash }) {
  const list = useAsync(() => api.mcpServers(), []);
  const [addOpen, setAddOpen] = useState(false);
  const [tests, setTests] = useState<Record<string, McpTestResult>>({});

  useGlobalEvents(["connector_status"], () => list.refresh());

  const servers = list.data ?? [];

  async function setTrust(s: McpServerInfo, v: boolean) {
    list.setData((prev) => prev?.map((x) => (x.id === s.id ? { ...x, trusted: v } : x)) ?? prev);
    try {
      const r = await api.trustMcpServer(s.id, v);
      list.setData((prev) => prev?.map((x) => (x.id === s.id ? { ...x, ...r } : x)) ?? prev);
    } catch (e) {
      list.setData((prev) => prev?.map((x) => (x.id === s.id ? { ...x, trusted: !v } : x)) ?? prev);
      flash((e as Error).message, "err");
    }
  }

  return (
    <div className="min-w-0">
      <div className="mb-3 flex min-w-0 flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 flex-1 text-[13px] text-fg-2">
          Tools from every server register as <code className="mono text-[11px] text-fg">mcp__&lt;name&gt;__&lt;tool&gt;</code>; they ask for approval until the server is trusted.
        </p>
        <Button variant="primary" size="sm" onClick={() => setAddOpen(true)} icon={<Plus size={14} strokeWidth={1.5} aria-hidden />}>
          Add server
        </Button>
      </div>
      {list.error && (
        <div className="mb-3">
          <ErrorBox onRetry={() => list.refresh(false)}>{list.error}</ErrorBox>
        </div>
      )}
      {list.loading && !list.data ? (
        <LoadingRows n={2} h="h-14" />
      ) : servers.length === 0 ? (
        <Empty>No MCP servers yet. Add one to give JARVIS its tools.</Empty>
      ) : (
        <ul aria-label="MCP servers" className="min-w-0 border-t border-rule-strong">
          {servers.map((s) => (
            <li key={s.id} className={cn("min-w-0 border-b border-rule px-3 py-2.5", s.state === "error" && "outline outline-1 -outline-offset-1 outline-signal")}>
              <div className="flex min-w-0 items-start gap-3">
                <Server size={16} strokeWidth={1.5} aria-hidden className={cn("mt-0.5 shrink-0", s.enabled ? "text-fg" : "text-fg-3")} />
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="mono text-[13px] font-medium text-fg">{s.name}</span>
                    <Tag tone="muted">{s.transport}</Tag>
                    {s.state && <StatePill state={s.state} detail={s.detail} />}
                    {!s.enabled && <Tag tone="muted">disabled</Tag>}
                    <Tag>
                      {s.toolCount} tool{s.toolCount === 1 ? "" : "s"}
                    </Tag>
                  </div>
                  <div className="mono mt-0.5 truncate text-[11px] text-fg-3" title={s.transport === "stdio" ? `${s.command ?? ""} ${s.args.join(" ")}` : s.url ?? undefined}>
                    {s.transport === "stdio" ? `${s.command ?? ""} ${s.args.join(" ")}` : s.url}
                  </div>
                  {s.detail && s.state !== "ready" && <div className="mt-0.5 break-words text-[11px] text-fg-2">{s.detail}</div>}
                  {Object.keys(s.env).length > 0 && <div className="mt-0.5 text-[11px] text-fg-3">env: {Object.keys(s.env).join(", ")}</div>}
                  {s.toolNames && s.toolNames.length > 0 && (
                    <Expandable summary={`Tools (${s.toolNames.length})`} className="mt-1.5">
                      <div className="flex min-w-0 flex-wrap gap-1">
                        {s.toolNames.map((t) => (
                          <Chip key={t}>{t}</Chip>
                        ))}
                      </div>
                    </Expandable>
                  )}
                  {tests[s.id] && (
                    <ResultLine ok={tests[s.id].ok} className="mt-2">
                      {tests[s.id].detail}
                      {tests[s.id].tools.length > 0 && (
                        <div className="mt-1 flex min-w-0 flex-wrap gap-1">
                          {tests[s.id].tools.map((t) => (
                            <Chip key={t.name} title={t.description}>
                              {t.name}
                            </Chip>
                          ))}
                        </div>
                      )}
                    </ResultLine>
                  )}
                </div>
              </div>
              <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2 pl-7">
                <span className="flex items-center gap-2">
                  <span aria-hidden className="label text-fg-3">
                    Trusted
                  </span>
                  <Toggle size="sm" checked={s.trusted} onChange={(v) => setTrust(s, v)} label={`Trust ${s.name}`} />
                </span>
                <AsyncButton
                  variant="ghost"
                  size="sm"
                  onClick={async () => {
                    const r = await api.testMcpServer(s.id);
                    setTests((t) => ({ ...t, [s.id]: r }));
                  }}
                  onError={(m) => flash(m, "err")}
                >
                  <FlaskConical size={14} strokeWidth={1.5} aria-hidden /> Test
                </AsyncButton>
                <AsyncButton
                  variant="ghost"
                  size="sm"
                  onClick={async () => {
                    await api.updateMcpServer(s.id, { enabled: !s.enabled });
                    list.refresh();
                  }}
                  onError={(m) => flash(m, "err")}
                >
                  {s.enabled ? "Disable" : "Enable"}
                </AsyncButton>
                <AsyncButton
                  variant="danger"
                  size="sm"
                  className="ml-auto"
                  onClick={async () => {
                    if (!confirm(`Remove MCP server "${s.name}"?`)) return;
                    await api.deleteMcpServer(s.id);
                    flash("Removed");
                    list.refresh();
                  }}
                  onError={(m) => flash(m, "err")}
                >
                  <Trash2 size={14} strokeWidth={1.5} aria-hidden /> Remove
                </AsyncButton>
              </div>
            </li>
          ))}
        </ul>
      )}
      <AddMcpDrawer
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onCreated={(r) => {
          list.refresh();
          flash(`Added ${r.name}`);
          if (r.test) setTests((t) => ({ ...t, [r.id]: r.test! }));
        }}
      />
    </div>
  );
}

function AddMcpDrawer({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (r: McpServerInfo & { test?: McpTestResult }) => void }) {
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<"stdio" | "http">("stdio");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [url, setUrl] = useState("");
  const [env, setEnv] = useState<{ k: string; v: string }[]>([]);
  const [trusted, setTrusted] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<McpTestResult | null>(null);
  const uid = useId();

  useEffect(() => {
    if (!open) return;
    setName("");
    setTransport("stdio");
    setCommand("");
    setArgs("");
    setUrl("");
    setEnv([]);
    setTrusted(false);
    setErr(null);
    setResult(null);
  }, [open]);

  const valid = /^[a-z0-9][a-z0-9_-]*$/i.test(name) && (transport === "stdio" ? !!command.trim() : /^https?:\/\//.test(url.trim()));
  const nameBad = !!name && !/^[a-z0-9][a-z0-9_-]*$/i.test(name);

  async function create() {
    const envObj: Record<string, string> = {};
    for (const { k, v } of env) if (k.trim()) envObj[k.trim()] = v;
    const body = {
      name: name.trim(),
      transport,
      command: transport === "stdio" ? command.trim() : undefined,
      args: transport === "stdio" ? splitArgs(args) : [],
      url: transport === "http" ? url.trim() : undefined,
      env: envObj,
      trusted,
      enabled: true,
    };
    const r = await api.createMcpServer(body);
    // The daemon reports the connect attempt under `discovery` (an McpTestResult);
    // `tools` is always an array, so it must not be read as a success signal.
    const test = r.discovery ?? r.test ?? (r.tools ? { ok: true, detail: `${r.tools.length} tools discovered`, tools: r.tools } : undefined);
    setResult(test ?? null);
    onCreated({ ...r, test });
    // Keep the drawer open on a failed connect so the error detail stays visible.
    if (!test || test.ok) onClose();
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Add MCP server"
      subtitle="stdio (a local command) or http (a remote endpoint)."
      footer={
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
          {err && (
            <div className="w-full">
              <ErrorBox>{err}</ErrorBox>
            </div>
          )}
          <AsyncButton onClick={create} disabled={!valid} onError={setErr}>
            <Plus size={16} strokeWidth={1.5} aria-hidden /> Add &amp; connect
          </AsyncButton>
        </div>
      }
    >
      <div className="flex min-w-0 flex-col gap-4">
        <div className="min-w-0">
          <Label htmlFor={`${uid}-name`} className="mb-1">
            Name (tool prefix)
          </Label>
          <Input id={`${uid}-name`} value={name} onChange={(e) => setName(e.target.value)} placeholder="github" className="mono" aria-invalid={nameBad ? true : undefined} aria-describedby={nameBad ? `${uid}-name-hint` : undefined} />
          {nameBad && (
            <p id={`${uid}-name-hint`} className="mt-1 text-[11px] text-fg">
              Letters, digits, _ and - only.
            </p>
          )}
        </div>
        <div className="min-w-0">
          <Label as="div" className="mb-1">
            Transport
          </Label>
          <Segmented
            value={transport}
            onChange={setTransport}
            ariaLabel="Transport"
            options={[
              { value: "stdio", label: "stdio" },
              { value: "http", label: "http" },
            ]}
          />
        </div>
        {transport === "stdio" ? (
          <>
            <div className="min-w-0">
              <Label htmlFor={`${uid}-cmd`} className="mb-1">
                Command
              </Label>
              <Input id={`${uid}-cmd`} value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" className="mono" />
            </div>
            <div className="min-w-0">
              <Label htmlFor={`${uid}-args`} className="mb-1">
                Arguments (space-separated, quotes allowed)
              </Label>
              <Input id={`${uid}-args`} value={args} onChange={(e) => setArgs(e.target.value)} placeholder="-y @modelcontextprotocol/server-filesystem /Users/me" className="mono" />
            </div>
          </>
        ) : (
          <div className="min-w-0">
            <Label htmlFor={`${uid}-url`} className="mb-1">
              URL
            </Label>
            <Input id={`${uid}-url`} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://mcp.example.com/sse" className="mono" />
          </div>
        )}
        <div className="min-w-0">
          <div className="mb-1 flex min-w-0 items-center justify-between gap-2">
            <Label as="div">Environment</Label>
            <Button variant="ghost" size="sm" onClick={() => setEnv([...env, { k: "", v: "" }])} aria-label="Add environment variable" icon={<Plus size={14} strokeWidth={1.5} aria-hidden />}>
              Add
            </Button>
          </div>
          {env.length === 0 ? (
            <p className="text-[11px] text-fg-3">No env vars. Values are stored and returned masked.</p>
          ) : (
            <div className="flex min-w-0 flex-col gap-1.5">
              {env.map((row, i) => (
                <div key={i} className="flex min-w-0 items-center gap-1.5">
                  <Input value={row.k} onChange={(e) => setEnv(env.map((r, j) => (j === i ? { ...r, k: e.target.value } : r)))} placeholder="KEY" aria-label={`Variable ${i + 1} name`} className="mono w-2/5" />
                  <Input type="password" autoComplete="off" value={row.v} onChange={(e) => setEnv(env.map((r, j) => (j === i ? { ...r, v: e.target.value } : r)))} placeholder="value" aria-label={`Variable ${i + 1} value`} className="mono flex-1" />
                  <Button variant="ghost" iconOnly aria-label={`Remove variable ${i + 1}`} onClick={() => setEnv(env.filter((_, j) => j !== i))} icon={<Trash2 size={16} strokeWidth={1.5} aria-hidden />} />
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="flex min-w-0 items-center justify-between gap-3 border-y border-rule py-2.5">
          <div className="min-w-0">
            <div className="text-[13px] text-fg">Trusted</div>
            <div className="text-[11px] text-fg-3">Trusted servers&apos; tools run without asking (risk write). Leave off for unknown servers.</div>
          </div>
          <Toggle checked={trusted} onChange={setTrusted} label="Trusted" />
        </div>
        {result && (
          <ResultLine ok={result.ok}>
            {result.detail}
            {result.tools.length > 0 && (
              <div className="mt-1 flex min-w-0 flex-wrap gap-1">
                {result.tools.map((t) => (
                  <Chip key={t.name}>{t.name}</Chip>
                ))}
              </div>
            )}
          </ResultLine>
        )}
      </div>
    </Drawer>
  );
}

function splitArgs(s: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}
