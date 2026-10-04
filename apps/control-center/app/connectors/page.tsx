"use client";
import { useEffect, useMemo, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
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
  Shield,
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
  Wifi,
  WifiOff,
} from "lucide-react";
import type { ConnectorInfoFull, ConnectorCategory, ConnectorRequirement, ChannelInfoFull, McpServerInfo, McpTestResult, SelfTestResult, PolicyDecision, NodeInfo, NodeTokenInfo, MintNodeTokenResponse } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useGlobalEvents } from "@/lib/ws";
import { Card, PageTitle, Button, Input, Label, Empty, cn } from "@/components/ui";
import { Pill, StatePill, Drawer, ErrorBox, LoadingRows, SectionTitle, Toggle, AsyncButton, useAsync, useFlash, RiskBadge, Expandable, fmtMs, Segmented, CopyButton, Notice } from "@/components/mk2";
import { timeAgo } from "@/lib/format";

type Icon = React.ComponentType<{ size?: number; className?: string }>;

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
    <div className="mx-auto max-w-6xl">
      <PageTitle
        title="Connectors"
        subtitle="Everything JARVIS can reach: tools, channels, MCP servers and the Macs lending theirs."
        action={<div className="flex items-center gap-2">{flashNode}</div>}
      />
      <div className="mb-5">
        <Segmented<Section>
          value={section}
          onChange={setSection}
          ariaLabel="Section"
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
    <div>
      <div className="mb-4 flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search connectors or tools…" className="pl-9" aria-label="Search connectors" />
          </div>
          <span className="hidden text-xs text-zinc-500 sm:inline">
            {readyTotal}/{connectors.length} ready
          </span>
          <Button variant="ghost" size="sm" onClick={() => list.refresh()} title="Refresh">
            <RefreshCw size={15} />
          </Button>
        </div>
        <div className="-mx-4 overflow-x-auto px-4 md:mx-0 md:px-0">
          <div className="flex w-max gap-1.5">
            <CatTab active={cat === "all"} onClick={() => setCat("all")} label="All" count={connectors.length} ready={readyTotal} />
            {categories.map((c) => (
              <CatTab key={c.id} active={cat === c.id} onClick={() => setCat(c.id)} label={CATEGORY_META[c.id].label} icon={CATEGORY_META[c.id].icon} count={c.count} ready={c.ready} />
            ))}
          </div>
        </div>
      </div>

      {list.error && (
        <div className="mb-4">
          <ErrorBox onRetry={() => list.refresh(false)}>{list.error}</ErrorBox>
        </div>
      )}

      {list.loading && !list.data ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="h-36 animate-pulse rounded-2xl bg-white/5" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <Empty>{connectors.length === 0 ? "No connectors registered. Is the daemon running Mark II?" : "Nothing matches."}</Empty>
      ) : (
        <motion.div layout className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <AnimatePresence initial={false}>
            {filtered.map((c) => (
              <motion.div key={c.id} layout initial={{ opacity: 0, scale: 0.98 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }}>
                <ConnectorCard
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
              </motion.div>
            ))}
          </AnimatePresence>
        </motion.div>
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
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "flex items-center gap-1.5 whitespace-nowrap rounded-xl border px-3 py-1.5 text-xs transition",
        active ? "border-indigo-400/40 bg-indigo-500/15 text-indigo-100" : "border-white/10 text-zinc-400 hover:bg-white/5 hover:text-zinc-200",
      )}
    >
      {Icon && <Icon size={13} />}
      {label}
      <span className={cn("rounded-md px-1 text-[10px]", ready === count ? "bg-emerald-500/20 text-emerald-300" : "bg-white/5 text-zinc-500")}>
        {ready}/{count}
      </span>
    </button>
  );
}

function ConnectorCard({ c, onOpen, onTrust }: { c: ConnectorInfoFull; onOpen: () => void; onTrust: (v: boolean) => void }) {
  const Icon = CATEGORY_META[c.category]?.icon ?? Plug;
  const state = stateOf(c);
  const detail = detailOf(c);
  const toolCount = c.toolCount ?? c.tools?.length ?? 0;
  return (
    <Card className="flex h-full flex-col p-4 transition hover:border-white/20">
      <button onClick={onOpen} className="flex flex-1 flex-col text-left">
        <div className="flex items-start gap-3">
          <div className={cn("grid h-10 w-10 shrink-0 place-items-center rounded-xl", state === "ready" ? "bg-indigo-500/15 text-indigo-200" : "bg-white/5 text-zinc-400")}>
            <Icon size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-medium text-zinc-100">{c.name}</span>
            </div>
            <div className="mt-0.5 line-clamp-2 text-xs text-zinc-400">{c.description}</div>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <StatePill state={state} detail={detail} />
          <Pill tone="zinc">
            {toolCount} tool{toolCount === 1 ? "" : "s"}
          </Pill>
          {c.eventSources?.length > 0 && <Pill tone="sky">{c.eventSources.filter((s) => s.running).length}/{c.eventSources.length} sources</Pill>}
          {c.host && <Pill tone="violet">host</Pill>}
          {nodeNameOf(c.id) && (
            <Pill tone="sky">
              <Laptop size={10} className="mr-1 inline" />
              via {nodeNameOf(c.id)}
            </Pill>
          )}
        </div>
        {detail && state !== "ready" && <div className="mt-2 line-clamp-2 text-[11px] text-zinc-500">{detail}</div>}
      </button>
      <div className="mt-3 flex items-center justify-between border-t border-white/5 pt-2.5">
        <span className="flex items-center gap-1.5 text-[11px] text-zinc-500">
          <Shield size={12} /> Trusted
        </span>
        <Toggle size="sm" checked={c.trusted} onChange={onTrust} label={`Trust ${c.name}`} />
      </div>
    </Card>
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
  if (requirements.length === 0) return <p className="text-xs text-zinc-500">Nothing to configure.</p>;
  return (
    <div className="flex flex-col gap-3">
      {requirements.map((r) => {
        const isSecret = r.kind === "secret";
        const configured = !!r.configured;
        const editing = !isSecret || !configured || replacing[r.key];
        return (
          <div key={r.key}>
            <div className="mb-1 flex items-center justify-between">
              <Label>
                {r.label}
                {r.optional && <span className="ml-1 text-zinc-600">(optional)</span>}
              </Label>
              <span className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-zinc-600">
                {isSecret && <KeyRound size={10} />}
                {r.kind}
              </span>
            </div>
            {r.kind === "oauth" || r.kind === "permission" || r.kind === "binary" ? (
              <div className={cn("rounded-xl border px-3 py-2 text-xs", configured ? "border-emerald-400/20 bg-emerald-500/5 text-emerald-200" : "border-white/10 bg-black/20 text-zinc-300")}>
                {configured ? "Configured" : r.kind === "oauth" ? "Not connected" : r.kind === "permission" ? "Permission not granted" : "Not found"}
                {r.help && <div className="mt-1 text-zinc-500">{r.help}</div>}
                {r.kind === "oauth" && r.key.startsWith("google") && (
                  <a href="/oauth/google/start" target="_blank" rel="noreferrer" className="mt-1 inline-flex items-center gap-1 text-indigo-300 hover:text-indigo-200">
                    Connect Google <ExternalLink size={11} />
                  </a>
                )}
              </div>
            ) : editing ? (
              <div className="flex items-center gap-2">
                <Input
                  type={isSecret && !reveal[r.key] ? "password" : "text"}
                  autoComplete="off"
                  value={values[r.key] ?? ""}
                  placeholder={r.placeholder ?? (isSecret ? "paste value" : "")}
                  onChange={(e) => setValues({ ...values, [r.key]: e.target.value })}
                />
                {isSecret && (
                  <button type="button" onClick={() => setReveal({ ...reveal, [r.key]: !reveal[r.key] })} className="text-zinc-500 hover:text-zinc-200" aria-label={reveal[r.key] ? "Hide" : "Show"}>
                    {reveal[r.key] ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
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
              <div className="flex items-center gap-2">
                <div className="mono flex-1 rounded-xl border border-white/10 bg-black/20 px-3 py-2 text-sm tracking-widest text-zinc-400">••••••••</div>
                <Button variant="ghost" size="sm" onClick={() => setReplacing({ ...replacing, [r.key]: true })}>
                  Replace
                </Button>
                <Button variant="ghost" size="sm" title="Clear the stored value" onClick={() => setValues({ ...values, [r.key]: "" })} className={values[r.key] === "" ? "text-red-300" : ""}>
                  {values[r.key] === "" ? "Will clear" : "Clear"}
                </Button>
              </div>
            )}
            {r.help && editing && <p className="mt-1 text-[11px] text-zinc-500">{r.help}</p>}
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
          <span className="flex items-center gap-2">
            <Icon size={16} className="text-indigo-300" /> {cur.name}
          </span>
        )
      }
      subtitle={
        cur && (
          <span className="flex flex-wrap items-center gap-2">
            <StatePill state={stateOf(cur)} />
            <span className="mono">{cur.id}</span>
            <span>{CATEGORY_META[cur.category]?.label}</span>
          </span>
        )
      }
      footer={
        cur && (
          <div className="flex flex-wrap items-center gap-2">
            {err && <span className="w-full truncate text-xs text-red-300">{err}</span>}
            <AsyncButton onClick={save} disabled={!hasChanges} onError={setErr}>
              <Save size={14} className="mr-1 inline" /> Save
            </AsyncButton>
            <AsyncButton variant="ghost" onClick={runTest} onError={setErr}>
              <FlaskConical size={14} className="mr-1 inline" /> Test
            </AsyncButton>
            <AsyncButton variant="ghost" onClick={refresh} onError={setErr} title="Re-check status and re-register tools">
              <RefreshCw size={14} />
            </AsyncButton>
            {test && (
              <span className={cn("ml-auto flex items-center gap-1 text-xs", test.ok ? "text-emerald-300" : "text-red-300")}>
                {test.ok ? <Check size={13} /> : null}
                {test.detail}
                {test.durationMs != null ? ` (${fmtMs(test.durationMs)})` : ""}
              </span>
            )}
          </div>
        )
      }
    >
      {cur && (
        <div className="flex flex-col gap-5">
          <p className="text-sm text-zinc-300">{cur.description}</p>
          {detailOf(cur) && (
            <div className={cn("rounded-xl border px-3 py-2 text-xs", stateOf(cur) === "ready" ? "border-emerald-400/20 bg-emerald-500/5 text-emerald-200" : stateOf(cur) === "error" ? "border-red-400/20 bg-red-500/5 text-red-200" : "border-amber-400/20 bg-amber-500/5 text-amber-100")}>
              {detailOf(cur)}
              {cur.missing && cur.missing.length > 0 && <div className="mt-1 text-zinc-400">Missing: {cur.missing.join(", ")}</div>}
            </div>
          )}

          <section>
            <SectionTitle>Setup</SectionTitle>
            <RequirementsForm requirements={cur.requirements} values={values} setValues={setValues} />
          </section>

          {cur.eventSources && cur.eventSources.length > 0 && (
            <section>
              <SectionTitle>Event sources</SectionTitle>
              <div className="flex flex-col gap-1">
                {cur.eventSources.map((s) => (
                  <div key={s.id} className="flex items-center gap-2 rounded-lg bg-black/20 px-2.5 py-1.5 text-xs">
                    <span className={cn("h-1.5 w-1.5 rounded-full", s.running ? "bg-emerald-400" : "bg-zinc-600")} />
                    <span className="mono text-zinc-300">{s.id}</span>
                    <span className="truncate text-zinc-500">{s.description}</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section>
            <SectionTitle
              action={
                <span className="text-[11px] text-zinc-500">
                  {cur.trusted ? "trusted" : "untrusted"} · defaults: read/write auto, send/destructive/shell ask
                </span>
              }
            >
              Tools &amp; policy
            </SectionTitle>
            {tools === undefined ? (
              <LoadingRows n={3} h="h-10" />
            ) : tools.length === 0 ? (
              <p className="text-xs text-zinc-500">No tools registered{stateOf(cur) !== "ready" ? " — finish setup first." : "."}</p>
            ) : (
              <div className="overflow-hidden rounded-xl border border-white/10">
                <table className="w-full text-xs">
                  <thead className="bg-white/[0.03] text-left text-[10px] uppercase tracking-wider text-zinc-500">
                    <tr>
                      <th className="px-3 py-2">Tool</th>
                      <th className="px-2 py-2">Risk</th>
                      <th className="px-2 py-2 text-right">Policy</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {tools.map((t) => (
                      <tr key={t.name} className="align-top">
                        <td className="px-3 py-2">
                          <div className="mono text-zinc-200">{t.name}</div>
                          <div className="line-clamp-2 text-[11px] text-zinc-500">{t.description}</div>
                          {t.hidden && <span className="text-[10px] text-zinc-600">hidden from agent</span>}
                        </td>
                        <td className="px-2 py-2">
                          <RiskBadge risk={t.risk} />
                        </td>
                        <td className="px-2 py-2 text-right">
                          <PolicyPicker value={t.policy} overridden={!!t.policyOverridden} onChange={(p) => setPolicy(t.name, p)} />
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

function PolicyPicker({ value, overridden, onChange }: { value: PolicyDecision; overridden: boolean; onChange: (p: PolicyDecision | null) => void }) {
  return (
    <div className="inline-flex flex-col items-end gap-0.5">
      <div className="inline-flex rounded-lg border border-white/10 bg-black/20 p-0.5" role="radiogroup" aria-label="Policy">
        {(["auto", "ask", "deny"] as PolicyDecision[]).map((p) => {
          const active = value === p;
          const tone = p === "auto" ? "text-emerald-300" : p === "deny" ? "text-red-300" : "text-amber-300";
          return (
            <button
              key={p}
              role="radio"
              aria-checked={active}
              onClick={() => onChange(p)}
              className={cn("rounded-md px-2 py-0.5 text-[11px] transition", active ? cn("bg-white/10", tone) : "text-zinc-500 hover:text-zinc-300")}
            >
              {p}
            </button>
          );
        })}
      </div>
      {overridden && (
        <button onClick={() => onChange(null)} className="text-[10px] text-zinc-500 underline-offset-2 hover:text-zinc-300 hover:underline">
          reset to default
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
    <div>
      {list.error && (
        <div className="mb-4">
          <ErrorBox onRetry={() => list.refresh(false)}>{list.error}</ErrorBox>
        </div>
      )}
      {list.loading && !list.data ? (
        <LoadingRows n={4} />
      ) : channels.length === 0 ? (
        <Empty>No channels reported by the daemon.</Empty>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {channels.map((ch) => (
            <ChannelCard key={ch.id} ch={ch} onOpen={() => setOpenId(ch.id)} onChanged={() => list.refresh()} flash={flash} />
          ))}
        </div>
      )}
      <ChannelDrawer ch={open} onClose={() => setOpenId(null)} onChanged={() => list.refresh()} flash={flash} />
    </div>
  );
}

function ChannelCard({ ch, onOpen, onChanged, flash }: { ch: ChannelInfoFull; onOpen: () => void; onChanged: () => void; flash: Flash }) {
  const state = stateOf(ch);
  const pending = ch.pending ?? [];
  const allow = ch.allowlistEntries ?? (ch.allowlist ?? []).map((t) => ({ target: t }));
  return (
    <Card className="p-4">
      <div className="flex items-start gap-3">
        <div className={cn("grid h-10 w-10 shrink-0 place-items-center rounded-xl", state === "ready" ? "bg-indigo-500/15 text-indigo-200" : "bg-white/5 text-zinc-400")}>
          <MessageCircle size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-zinc-100">{ch.name}</span>
            <StatePill state={state} detail={detailOf(ch)} />
            {ch.running && <Pill tone="emerald" live>running</Pill>}
          </div>
          <div className="mt-0.5 text-[11px] text-zinc-500">
            {ch.capabilities.inbound ? "two-way" : "notify only"} · {ch.capabilities.markdown} markdown · {ch.capabilities.maxLength.toLocaleString()} chars
            {ch.capabilities.images ? " · images" : ""}
          </div>
          {detailOf(ch) && state !== "ready" && <div className="mt-1 text-[11px] text-zinc-500">{detailOf(ch)}</div>}
        </div>
      </div>

      {pending.length > 0 && (
        <div className="mt-3 rounded-xl border border-amber-400/20 bg-amber-500/5 p-2.5">
          <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200">Pairing requests</div>
          <div className="flex flex-col gap-1.5">
            {pending.map((p) => (
              <div key={p.code} className="flex items-center gap-2 text-xs">
                <span className="mono rounded-md bg-black/30 px-2 py-0.5 text-amber-100">{p.code}</span>
                <span className="min-w-0 flex-1 truncate text-zinc-300">
                  {p.name ?? p.target} <span className="text-zinc-500">· {timeAgo(p.ts)}</span>
                </span>
                <AsyncButton
                  size="sm"
                  variant="success"
                  onClick={async () => {
                    await api.confirmPairing(ch.id, p.code, p.name);
                    flash(`Paired ${p.name ?? p.target}`);
                    onChanged();
                  }}
                  onError={(m) => flash(m, "err")}
                >
                  <Check size={12} className="mr-1 inline" /> Confirm
                </AsyncButton>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="mt-3 flex items-center justify-between">
        <span className="text-[11px] text-zinc-500">
          {allow.length} allowlisted{allow.length ? `: ${allow.slice(0, 2).map((a) => a.name ?? a.target).join(", ")}${allow.length > 2 ? "…" : ""}` : ""}
        </span>
        <Button variant="ghost" size="sm" onClick={onOpen}>
          Manage
        </Button>
      </div>
    </Card>
  );
}

function ChannelDrawer({ ch, onClose, onChanged, flash }: { ch: ChannelInfoFull | null; onClose: () => void; onChanged: () => void; flash: Flash }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [code, setCode] = useState("");
  const [testText, setTestText] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [testRes, setTestRes] = useState<string | null>(null);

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
        <span className="flex items-center gap-2">
          <StatePill state={stateOf(ch)} /> <span className="mono">{ch.id}</span>
        </span>
      }
      footer={
        <div className="flex flex-wrap items-center gap-2">
          {err && <span className="w-full truncate text-xs text-red-300">{err}</span>}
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
            <Save size={14} className="mr-1 inline" /> Save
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
            <Send size={14} className="mr-1 inline" /> Test message
          </AsyncButton>
          {testRes && <span className={cn("ml-auto text-xs", testRes.startsWith("✓") ? "text-emerald-300" : "text-red-300")}>{testRes}</span>}
        </div>
      }
    >
      <div className="flex flex-col gap-5">
        {detailOf(ch) && <p className="text-xs text-zinc-400">{detailOf(ch)}</p>}
        <section>
          <SectionTitle>Setup</SectionTitle>
          <RequirementsForm requirements={ch.requirements} values={values} setValues={setValues} />
        </section>

        {ch.capabilities.inbound && (
          <section>
            <SectionTitle>Pairing</SectionTitle>
            <p className="mb-2 text-[11px] text-zinc-500">
              Unknown senders who message the bot get a 6-digit code. Confirm it here to allowlist them.
            </p>
            {pending.length > 0 && (
              <div className="mb-2 flex flex-col gap-1.5">
                {pending.map((p) => (
                  <div key={p.code} className="flex items-center gap-2 rounded-lg border border-amber-400/20 bg-amber-500/5 px-2.5 py-1.5 text-xs">
                    <span className="mono text-amber-100">{p.code}</span>
                    <span className="min-w-0 flex-1 truncate text-zinc-300">{p.name ?? p.target}</span>
                    <span className="text-zinc-500">{timeAgo(p.ts)}</span>
                    <AsyncButton
                      size="sm"
                      variant="success"
                      onClick={async () => {
                        await api.confirmPairing(ch.id, p.code, p.name);
                        flash("Paired");
                        onChanged();
                      }}
                      onError={setErr}
                    >
                      Confirm
                    </AsyncButton>
                  </div>
                ))}
              </div>
            )}
            <div className="flex items-center gap-2">
              <Input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="Enter a 6-digit code" inputMode="numeric" className="mono" />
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

        <section>
          <SectionTitle>Allowlist ({allow.length})</SectionTitle>
          {allow.length === 0 ? (
            <p className="text-xs text-zinc-500">Nobody yet.</p>
          ) : (
            <div className="flex flex-col gap-1">
              {allow.map((a) => (
                <div key={a.target} className="flex items-center gap-2 rounded-lg bg-black/20 px-2.5 py-1.5 text-xs">
                  <span className="min-w-0 flex-1 truncate text-zinc-200">
                    {a.name ?? a.target}
                    {a.name && <span className="mono ml-2 text-zinc-500">{a.target}</span>}
                  </span>
                  <AsyncButton
                    size="sm"
                    variant="ghost"
                    className="text-red-200"
                    onClick={async () => {
                      if (!confirm(`Revoke ${a.name ?? a.target}?`)) return;
                      await api.revokePairing(ch.id, a.target);
                      flash("Revoked");
                      onChanged();
                    }}
                    onError={setErr}
                  >
                    <Trash2 size={12} />
                  </AsyncButton>
                </div>
              ))}
            </div>
          )}
        </section>

        <section>
          <SectionTitle>Test</SectionTitle>
          <Input value={testText} onChange={(e) => setTestText(e.target.value)} placeholder="Optional message text (default: a short hello)" />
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
    <div className="flex flex-col gap-4">
      <Notice>
        A <b>node</b> is a Mac running this same daemon with <span className="mono">JARVIS_MODE=node</span>. It connects <i>out</i> to this hub and lends its Mac-only tools
        (iMessage, Apple apps, screenshots, local shell/files, Shortcuts…). When the Mac is off those connectors report <i>unavailable — &lt;mac&gt; offline</i> and JARVIS
        uses hub-side alternatives. Hub policy, approvals and audit apply to lent tools exactly as to local ones.
      </Notice>

      {list.error && <ErrorBox onRetry={() => list.refresh(false)}>{list.error}</ErrorBox>}

      <SectionTitle
        action={
          <span className="text-xs text-zinc-500">
            {online}/{nodes.length} online
          </span>
        }
      >
        Connected Macs
      </SectionTitle>
      {list.loading && !list.data ? (
        <LoadingRows n={2} />
      ) : nodes.length === 0 ? (
        <Empty>No Mac has connected yet. Mint a token below and run the install command on the Mac.</Empty>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {nodes.map((n) => (
            <NodeCard key={n.name} n={n} />
          ))}
        </div>
      )}

      <SectionTitle>Node tokens</SectionTitle>
      <MintTokenCard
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
    </div>
  );
}

function NodeCard({ n }: { n: NodeInfo }) {
  const ready = n.connectors.filter((c) => c.state === "ready").length;
  return (
    <Card className="p-4">
      <div className="flex items-start gap-3">
        <div className={cn("grid h-10 w-10 shrink-0 place-items-center rounded-xl", n.online ? "bg-emerald-500/15 text-emerald-200" : "bg-white/5 text-zinc-400")}>
          <Laptop size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="mono text-sm font-medium text-zinc-100">{n.name}</span>
            {n.online ? (
              <Pill tone="emerald" live>
                <Wifi size={10} className="mr-1 inline" />
                online
              </Pill>
            ) : (
              <Pill tone="zinc">
                <WifiOff size={10} className="mr-1 inline" />
                offline
              </Pill>
            )}
            {n.platform && <Pill tone="zinc">{n.platform}</Pill>}
            {n.version && <Pill tone="zinc">v{n.version}</Pill>}
          </div>
          <div className="mt-0.5 text-[11px] text-zinc-500">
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
        </div>
      </div>

      {n.connectors.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {n.connectors.map((c) => (
            <span key={c.hubId} title={`${c.hubId}${c.detail ? ` — ${c.detail}` : ""}`} className="inline-flex items-center gap-1.5 rounded-md bg-black/30 px-1.5 py-0.5 text-[10px] text-zinc-300">
              <span className={cn("h-1.5 w-1.5 rounded-full", c.state === "ready" ? "bg-emerald-400" : c.state === "unavailable" ? "bg-zinc-500" : "bg-amber-400")} />
              {c.name}
              <span className="text-zinc-500">{c.toolCount}</span>
            </span>
          ))}
        </div>
      )}

      {n.online && n.tools.length > 0 && (
        <Expandable summary={`Tools lent (${n.tools.length})`} className="mt-3">
          <div className="flex flex-wrap gap-1">
            {n.tools.map((t) => (
              <span key={t} className={cn("mono rounded-md bg-black/30 px-1.5 py-0.5 text-[10px]", t.endsWith(`__${n.name}`) ? "text-sky-200" : "text-zinc-200")} title={t.endsWith(`__${n.name}`) ? "Mac variant of a hub tool with the same name" : undefined}>
                {t}
              </span>
            ))}
          </div>
        </Expandable>
      )}
      {n.channels.length > 0 && (
        <div className="mt-2 text-[11px] text-zinc-500">
          Channels: {n.channels.map((c) => (c.hubId === c.id ? c.name : `${c.name} (as ${c.hubId})`)).join(", ")}
        </div>
      )}
    </Card>
  );
}

function MintTokenCard({ tokens, minted, onMinted, onRevoked, flash }: { tokens: NodeTokenInfo[]; minted: MintNodeTokenResponse | null; onMinted: (m: MintNodeTokenResponse) => void; onRevoked: (t: NodeTokenInfo) => void; flash: Flash }) {
  const [name, setName] = useState("macbook");
  const [err, setErr] = useState<string | null>(null);
  const valid = /^[a-z][a-z0-9_-]{0,31}$/.test(name);

  return (
    <Card className="p-4">
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <div className="flex-1">
            <Label>Node name (lowercase, becomes JARVIS_NODE_NAME)</Label>
            <Input value={name} onChange={(e) => setName(e.target.value.trim().toLowerCase())} placeholder="macbook" aria-label="Node name" className="mono" />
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
            <KeyRound size={14} className="mr-1 inline" /> Mint token
          </AsyncButton>
        </div>
        {!valid && name && <div className="text-[11px] text-amber-200">Use lowercase letters, digits, _ and -; start with a letter; up to 32 chars.</div>}
        {err && <ErrorBox>{err}</ErrorBox>}

        {minted && (
          <div className="rounded-xl border border-emerald-400/20 bg-emerald-500/5 p-3">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-emerald-200">Run this on the Mac “{minted.tokenInfo.name}” — shown once</span>
              <CopyButton text={minted.install} label="Copy command" />
            </div>
            <pre className="mono overflow-x-auto whitespace-pre-wrap break-all rounded-lg bg-black/40 p-2.5 text-[11px] leading-relaxed text-zinc-100">{minted.install}</pre>
            <div className="mt-1.5 text-[11px] text-zinc-500">
              From a clone of the JARVIS repo on that Mac. It writes <span className="mono">~/Library/LaunchAgents/com.jarvis.node.plist</span> (KeepAlive, RunAtLoad) so the node connects to{" "}
              <span className="mono">{minted.hubUrl}</span> whenever the Mac is awake. Remove with <span className="mono">bash scripts/uninstall-node-launchd.sh</span>. The token is stored only as a hash
              here; if you lose it, revoke and mint again.
            </div>
          </div>
        )}

        {tokens.length === 0 ? (
          <div className="text-xs text-zinc-500">No node tokens yet.</div>
        ) : (
          <div className="flex flex-col divide-y divide-white/5">
            {tokens.map((t) => (
              <div key={t.id} className="flex items-center gap-3 py-2 text-xs">
                <KeyRound size={13} className="shrink-0 text-zinc-500" />
                <span className="mono text-zinc-100">{t.name}</span>
                {t.online ? <Pill tone="emerald" live>in use</Pill> : <Pill tone="zinc">idle</Pill>}
                <span className="min-w-0 flex-1 truncate text-zinc-500">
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
                  <Trash2 size={12} className="mr-1 inline" /> Revoke
                </AsyncButton>
              </div>
            ))}
          </div>
        )}
      </div>
    </Card>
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
    <div>
      <div className="mb-4 flex items-center justify-between">
        <p className="text-xs text-zinc-500">
          Tools from every server register as <code className="mono">mcp__&lt;name&gt;__&lt;tool&gt;</code>; they ask for approval until the server is trusted.
        </p>
        <Button size="sm" onClick={() => setAddOpen(true)}>
          <Plus size={15} className="sm:mr-1" />
          <span className="hidden sm:inline">Add server</span>
        </Button>
      </div>
      {list.error && (
        <div className="mb-4">
          <ErrorBox onRetry={() => list.refresh(false)}>{list.error}</ErrorBox>
        </div>
      )}
      {list.loading && !list.data ? (
        <LoadingRows n={2} />
      ) : servers.length === 0 ? (
        <Empty>No MCP servers yet. Add one to give JARVIS its tools.</Empty>
      ) : (
        <div className="flex flex-col gap-2">
          {servers.map((s) => (
            <Card key={s.id} className="p-4">
              <div className="flex items-start gap-3">
                <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-violet-500/15 text-violet-200">
                  <Server size={18} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="mono text-sm font-medium text-zinc-100">{s.name}</span>
                    <Pill tone="zinc">{s.transport}</Pill>
                    {s.state && <StatePill state={s.state} detail={s.detail} />}
                    {!s.enabled && <Pill tone="zinc">disabled</Pill>}
                    <Pill tone="indigo">
                      {s.toolCount} tool{s.toolCount === 1 ? "" : "s"}
                    </Pill>
                  </div>
                  <div className="mono mt-0.5 truncate text-[11px] text-zinc-500">
                    {s.transport === "stdio" ? `${s.command ?? ""} ${s.args.join(" ")}` : s.url}
                  </div>
                  {s.detail && s.state !== "ready" && <div className="mt-1 text-[11px] text-zinc-500">{s.detail}</div>}
                  {Object.keys(s.env).length > 0 && (
                    <div className="mt-1 text-[11px] text-zinc-500">env: {Object.keys(s.env).join(", ")}</div>
                  )}
                  {s.toolNames && s.toolNames.length > 0 && (
                    <Expandable summary={`Tools (${s.toolNames.length})`} className="mt-1.5">
                      <div className="flex flex-wrap gap-1">
                        {s.toolNames.map((t) => (
                          <span key={t} className="mono rounded-md bg-white/5 px-1.5 py-0.5 text-[10px] text-zinc-300">
                            {t}
                          </span>
                        ))}
                      </div>
                    </Expandable>
                  )}
                  {tests[s.id] && (
                    <div className={cn("mt-2 rounded-lg border px-2.5 py-1.5 text-xs", tests[s.id].ok ? "border-emerald-400/20 bg-emerald-500/5 text-emerald-200" : "border-red-400/20 bg-red-500/5 text-red-200")}>
                      {tests[s.id].detail}
                      {tests[s.id].tools.length > 0 && (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {tests[s.id].tools.map((t) => (
                            <span key={t.name} title={t.description} className="mono rounded-md bg-black/30 px-1.5 py-0.5 text-[10px] text-zinc-200">
                              {t.name}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-white/5 pt-2.5">
                <span className="flex items-center gap-2 text-[11px] text-zinc-500">
                  <Shield size={12} /> Trusted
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
                  <FlaskConical size={13} className="mr-1 inline" /> Test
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
                  variant="ghost"
                  size="sm"
                  className="ml-auto text-red-200"
                  onClick={async () => {
                    if (!confirm(`Remove MCP server "${s.name}"?`)) return;
                    await api.deleteMcpServer(s.id);
                    flash("Removed");
                    list.refresh();
                  }}
                  onError={(m) => flash(m, "err")}
                >
                  <Trash2 size={13} />
                </AsyncButton>
              </div>
            </Card>
          ))}
        </div>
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
        <div className="flex items-center justify-between gap-2">
          {err ? <span className="truncate text-xs text-red-300">{err}</span> : <span />}
          <AsyncButton onClick={create} disabled={!valid} onError={setErr}>
            <Plus size={14} className="mr-1 inline" /> Add &amp; connect
          </AsyncButton>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        <div>
          <Label>Name (tool prefix)</Label>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="github" className="mono" />
          {name && !/^[a-z0-9][a-z0-9_-]*$/i.test(name) && <div className="mt-1 text-[11px] text-red-300">Letters, digits, _ and - only.</div>}
        </div>
        <div>
          <Label>Transport</Label>
          <Segmented
            value={transport}
            onChange={setTransport}
            options={[
              { value: "stdio", label: "stdio" },
              { value: "http", label: "http" },
            ]}
          />
        </div>
        {transport === "stdio" ? (
          <>
            <div>
              <Label>Command</Label>
              <Input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" className="mono" />
            </div>
            <div>
              <Label>Arguments (space-separated, quotes allowed)</Label>
              <Input value={args} onChange={(e) => setArgs(e.target.value)} placeholder="-y @modelcontextprotocol/server-filesystem /Users/me" className="mono" />
            </div>
          </>
        ) : (
          <div>
            <Label>URL</Label>
            <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://mcp.example.com/sse" className="mono" />
          </div>
        )}
        <div>
          <div className="mb-1 flex items-center justify-between">
            <Label>Environment</Label>
            <button type="button" onClick={() => setEnv([...env, { k: "", v: "" }])} className="text-[11px] text-indigo-300 hover:text-indigo-200">
              + add
            </button>
          </div>
          {env.length === 0 ? (
            <p className="text-[11px] text-zinc-500">No env vars. Values are stored and returned masked.</p>
          ) : (
            <div className="flex flex-col gap-1.5">
              {env.map((row, i) => (
                <div key={i} className="flex items-center gap-1.5">
                  <Input value={row.k} onChange={(e) => setEnv(env.map((r, j) => (j === i ? { ...r, k: e.target.value } : r)))} placeholder="KEY" className="mono w-2/5" />
                  <Input type="password" autoComplete="off" value={row.v} onChange={(e) => setEnv(env.map((r, j) => (j === i ? { ...r, v: e.target.value } : r)))} placeholder="value" className="mono flex-1" />
                  <button type="button" onClick={() => setEnv(env.filter((_, j) => j !== i))} aria-label="Remove" className="text-zinc-500 hover:text-red-300">
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="flex items-center justify-between rounded-xl border border-white/10 px-3 py-2">
          <div>
            <div className="text-sm text-zinc-200">Trusted</div>
            <div className="text-[11px] text-zinc-500">Trusted servers&apos; tools run without asking (risk write). Leave off for unknown servers.</div>
          </div>
          <Toggle checked={trusted} onChange={setTrusted} label="Trusted" />
        </div>
        {result && (
          <div className={cn("rounded-xl border px-3 py-2 text-xs", result.ok ? "border-emerald-400/20 bg-emerald-500/5 text-emerald-200" : "border-red-400/20 bg-red-500/5 text-red-200")}>
            {result.detail}
            {result.tools.length > 0 && (
              <div className="mt-1 flex flex-wrap gap-1">
                {result.tools.map((t) => (
                  <span key={t.name} className="mono rounded-md bg-black/30 px-1.5 py-0.5 text-[10px]">
                    {t.name}
                  </span>
                ))}
              </div>
            )}
          </div>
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
