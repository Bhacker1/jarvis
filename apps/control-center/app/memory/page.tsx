"use client";
import { useEffect, useMemo, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Brain, Search, Pin, PinOff, Pencil, Archive, ArchiveRestore, Trash2, Plus, Save, User, Sparkles, X, Library, RefreshCw, Moon, Network, FileText } from "lucide-react";
import type { Memory, MemoryKind, MemoryProfile, MemoryStats } from "@jarvis/shared";
import { MEMORY_KINDS } from "@jarvis/shared";
import { api, ENTITY_KINDS } from "@/lib/api";
import type { DreamRun, EntityKind, EntityLookupResult, KnowledgeEntity, KnowledgeHit, KnowledgeSourceInfo, KnowledgeStats } from "@/lib/api";
import { Card, PageTitle, Button, Input, Select, Label, Empty, Textarea, cn } from "@/components/ui";
import { Pill, Drawer, ErrorBox, LoadingRows, SectionTitle, AsyncButton, useAsync, useFlash, fmtDateTime, Segmented, StatePill } from "@/components/mk2";
import { Markdown } from "@/components/Markdown";
import { timeAgo } from "@/lib/format";

const KIND_TONE: Record<MemoryKind, "indigo" | "violet" | "emerald" | "sky" | "amber" | "zinc"> = {
  fact: "indigo",
  preference: "violet",
  person: "emerald",
  project: "sky",
  event: "amber",
  routine: "zinc",
};

function useDebounced<T>(v: T, ms: number): T {
  const [d, setD] = useState(v);
  useEffect(() => {
    const t = setTimeout(() => setD(v), ms);
    return () => clearTimeout(t);
  }, [v, ms]);
  return d;
}

type Tab = "memories" | "knowledge";

export default function MemoryPage() {
  const [tab, setTab] = useState<Tab>("memories");
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<MemoryKind | "">("");
  const [includeArchived, setIncludeArchived] = useState(false);
  const dq = useDebounced(q.trim(), 250);
  const list = useAsync<Memory[]>(() => api.memories({ q: dq || undefined, kind, limit: 100, includeArchived }), [dq, kind, includeArchived]);
  const stats = useAsync<MemoryStats>(() => api.memoryStats(), []);
  const profile = useAsync<MemoryProfile>(() => api.memoryProfile(), []);
  const [editing, setEditing] = useState<Memory | null>(null);
  const [adding, setAdding] = useState(false);
  const [profileEdit, setProfileEdit] = useState<string | null>(null);
  const { flash, node: flashNode } = useFlash();

  const memories = list.data ?? [];
  const sorted = useMemo(() => [...memories].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt), [memories]);

  function patchLocal(m: Memory) {
    list.setData((prev) => prev?.map((x) => (x.id === m.id ? m : x)) ?? prev);
  }
  async function mutate<T>(fn: () => Promise<T>, msg?: string) {
    try {
      const r = await fn();
      if (msg) flash(msg);
      stats.refresh();
      return r;
    } catch (e) {
      flash((e as Error).message, "err");
      list.refresh();
      throw e;
    }
  }

  async function togglePin(m: Memory) {
    patchLocal({ ...m, pinned: !m.pinned });
    await mutate(() => api.pinMemory(m.id, !m.pinned).then(patchLocal));
  }
  async function toggleArchive(m: Memory) {
    patchLocal({ ...m, archived: !m.archived });
    await mutate(() => api.updateMemory(m.id, { archived: !m.archived }).then(patchLocal), m.archived ? "Restored" : "Archived");
    if (!includeArchived) list.refresh();
  }
  async function remove(m: Memory) {
    if (!confirm(`Forget "${m.subject}" permanently?`)) return;
    list.setData((prev) => prev?.filter((x) => x.id !== m.id) ?? prev);
    await mutate(() => api.deleteMemory(m.id), "Forgotten");
  }

  const profileText = profile.data?.summary ?? profile.data?.profile ?? "";

  return (
    <div className="mx-auto max-w-5xl">
      <PageTitle
        title="Memory"
        subtitle="What JARVIS has learned about you and your world."
        action={
          <div className="flex items-center gap-2">
            {flashNode}
            <Segmented
              value={tab}
              onChange={setTab}
              size="sm"
              ariaLabel="Memory section"
              options={[
                { value: "memories", label: "Memories" },
                { value: "knowledge", label: "Knowledge" },
              ]}
            />
            {tab === "memories" && (
              <Button size="sm" onClick={() => setAdding(true)}>
                <Plus size={15} className="sm:mr-1" />
                <span className="hidden sm:inline">Add memory</span>
              </Button>
            )}
          </div>
        }
      />

      {tab === "knowledge" && <KnowledgeTab flash={flash} />}

      {/* Stats row */}
      <div className={cn(tab !== "memories" && "hidden")}>
      <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Memories" value={stats.data?.total ?? memories.length} />
        <Stat label="Pinned" value={stats.data?.pinned ?? memories.filter((m) => m.pinned).length} accent="text-amber-300" />
        <Stat label="Kinds" value={Object.keys(stats.data?.byKind ?? {}).length} accent="text-violet-300" />
        <Card className="p-4">
          <div className="text-sm font-medium text-zinc-200">{stats.data?.lastExtractedAt ? timeAgo(stats.data.lastExtractedAt) : "never"}</div>
          <div className="mt-1 text-xs text-zinc-400">Last extraction</div>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        {/* List */}
        <div className="lg:col-span-2">
          <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" />
              <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search memories (full-text)…" className="pl-9" aria-label="Search memories" />
              {q && (
                <button onClick={() => setQ("")} aria-label="Clear" className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-200">
                  <X size={14} />
                </button>
              )}
            </div>
            <Select value={kind} onChange={(e) => setKind(e.target.value as MemoryKind | "")} className="sm:w-40" aria-label="Kind">
              <option value="">All kinds</option>
              {MEMORY_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                  {stats.data?.byKind?.[k] ? ` (${stats.data.byKind[k]})` : ""}
                </option>
              ))}
            </Select>
            <label className="flex items-center gap-1.5 text-xs text-zinc-400">
              <input type="checkbox" checked={includeArchived} onChange={(e) => setIncludeArchived(e.target.checked)} className="accent-indigo-500" />
              archived
            </label>
          </div>

          {list.error && (
            <div className="mb-3">
              <ErrorBox onRetry={() => list.refresh(false)}>{list.error}</ErrorBox>
            </div>
          )}
          {list.loading && !list.data ? (
            <LoadingRows n={5} h="h-20" />
          ) : sorted.length === 0 ? (
            <Empty>
              {dq || kind ? "No memories match." : "Nothing remembered yet. JARVIS extracts facts after each conversation, or add one by hand."}
            </Empty>
          ) : (
            <motion.div layout className="flex flex-col gap-2">
              <AnimatePresence initial={false}>
                {sorted.map((m) => (
                  <motion.div key={m.id} layout initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, scale: 0.98 }}>
                    <MemoryRow m={m} onPin={() => togglePin(m)} onEdit={() => setEditing(m)} onArchive={() => toggleArchive(m)} onDelete={() => remove(m)} />
                  </motion.div>
                ))}
              </AnimatePresence>
            </motion.div>
          )}
        </div>

        {/* Profile */}
        <div>
          <SectionTitle
            action={
              <div className="flex items-center gap-1">
                <AsyncButton
                  variant="ghost"
                  size="sm"
                  title="Regenerate with the fast model"
                  onClick={async () => {
                    const p = await api.regenerateMemoryProfile();
                    profile.setData(p);
                    flash("Profile regenerated");
                  }}
                  onError={(m) => flash(m, "err")}
                >
                  <Sparkles size={13} />
                </AsyncButton>
                <Button variant="ghost" size="sm" title="Edit" onClick={() => setProfileEdit(profileText)}>
                  <Pencil size={13} />
                </Button>
              </div>
            }
          >
            Profile
          </SectionTitle>
          <Card className="p-4">
            {profile.loading && !profile.data ? (
              <LoadingRows n={3} h="h-6" />
            ) : profile.error ? (
              <ErrorBox onRetry={() => profile.refresh(false)}>{profile.error}</ErrorBox>
            ) : profileEdit !== null ? (
              <div className="flex flex-col gap-2">
                <Textarea rows={14} value={profileEdit} onChange={(e) => setProfileEdit(e.target.value)} className="text-xs" />
                <div className="flex items-center justify-end gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setProfileEdit(null)}>
                    Cancel
                  </Button>
                  <AsyncButton
                    size="sm"
                    onClick={async () => {
                      const p = await api.updateMemoryProfile(profileEdit);
                      profile.setData(p);
                      setProfileEdit(null);
                      flash("Profile saved");
                    }}
                    onError={(m) => flash(m, "err")}
                  >
                    <Save size={13} className="mr-1 inline" /> Save
                  </AsyncButton>
                </div>
              </div>
            ) : profileText ? (
              <div className="text-sm text-zinc-200">
                <Markdown text={profileText} />
              </div>
            ) : (
              <div className="flex flex-col items-center gap-2 py-4 text-center text-xs text-zinc-500">
                <User size={22} className="text-zinc-600" />
                No profile yet. It is generated once a few facts are known.
              </div>
            )}
            {profile.data && profileEdit === null && (
              <div className="mt-3 flex flex-wrap gap-x-3 border-t border-white/5 pt-2 text-[11px] text-zinc-500">
                <span>{profile.data.updatedAt ? `updated ${timeAgo(profile.data.updatedAt)}` : "never generated"}</span>
                {profile.data.factCount != null && <span>{profile.data.factCount} facts</span>}
                {profile.data.staleCount ? <span className="text-amber-300">{profile.data.staleCount} new since</span> : null}
                {profile.data.generatedBy && <span>by {profile.data.generatedBy}</span>}
              </div>
            )}
          </Card>
        </div>
      </div>

      </div>

      <MemoryEditor
        memory={editing}
        open={!!editing || adding}
        onClose={() => {
          setEditing(null);
          setAdding(false);
        }}
        onSaved={(m, created) => {
          if (created) list.setData((prev) => (prev ? [m, ...prev] : [m]));
          else patchLocal(m);
          stats.refresh();
          flash(created ? "Remembered" : "Saved");
        }}
      />
    </div>
  );
}

function Stat({ label, value, accent = "text-indigo-300" }: { label: string; value: number; accent?: string }) {
  return (
    <Card className="p-4">
      <div className={cn("text-2xl font-semibold tabular-nums", accent)}>{value}</div>
      <div className="mt-1 text-xs text-zinc-400">{label}</div>
    </Card>
  );
}

function MemoryRow({ m, onPin, onEdit, onArchive, onDelete }: { m: Memory; onPin: () => void; onEdit: () => void; onArchive: () => void; onDelete: () => void }) {
  return (
    <Card className={cn("p-3.5", m.archived && "opacity-60", m.pinned && "border-amber-400/20")}>
      <div className="flex items-start gap-3">
        <div className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-white/5 text-zinc-400">
          <Brain size={15} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-medium text-zinc-100">{m.subject}</span>
            <Pill tone={KIND_TONE[m.kind] ?? "zinc"}>{m.kind}</Pill>
            {m.pinned && (
              <Pill tone="amber">
                <Pin size={10} /> pinned
              </Pill>
            )}
            {m.archived && <Pill tone="zinc">archived</Pill>}
          </div>
          <p className="mt-1 whitespace-pre-wrap text-sm text-zinc-300">{m.content}</p>
          <div className="mt-1.5 flex flex-wrap gap-x-3 text-[10px] text-zinc-500">
            <span title="confidence">{Math.round(m.confidence * 100)}% sure</span>
            <span>
              from {m.source}
              {m.sourceRef ? ` (${m.sourceRef.slice(0, 12)})` : ""}
            </span>
            <span title={fmtDateTime(m.updatedAt)}>{timeAgo(m.updatedAt)}</span>
            {m.lastUsedAt && <span>used {timeAgo(m.lastUsedAt)}</span>}
          </div>
        </div>
        <div className="flex shrink-0 flex-col gap-1 sm:flex-row">
          <IconBtn title={m.pinned ? "Unpin" : "Pin"} onClick={onPin}>
            {m.pinned ? <PinOff size={14} /> : <Pin size={14} />}
          </IconBtn>
          <IconBtn title="Edit" onClick={onEdit}>
            <Pencil size={14} />
          </IconBtn>
          <IconBtn title={m.archived ? "Restore" : "Archive"} onClick={onArchive}>
            {m.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
          </IconBtn>
          <IconBtn title="Forget" onClick={onDelete} danger>
            <Trash2 size={14} />
          </IconBtn>
        </div>
      </div>
    </Card>
  );
}

function IconBtn({ children, title, onClick, danger }: { children: React.ReactNode; title: string; onClick: () => void; danger?: boolean }) {
  return (
    <button onClick={onClick} title={title} aria-label={title} className={cn("grid h-7 w-7 place-items-center rounded-lg text-zinc-500 transition hover:bg-white/5", danger ? "hover:text-red-300" : "hover:text-zinc-200")}>
      {children}
    </button>
  );
}

function MemoryEditor({ memory, open, onClose, onSaved }: { memory: Memory | null; open: boolean; onClose: () => void; onSaved: (m: Memory, created: boolean) => void }) {
  const [kind, setKind] = useState<MemoryKind>("fact");
  const [subject, setSubject] = useState("");
  const [content, setContent] = useState("");
  const [confidence, setConfidence] = useState(0.9);
  const [pinned, setPinned] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setKind(memory?.kind ?? "fact");
    setSubject(memory?.subject ?? "");
    setContent(memory?.content ?? "");
    setConfidence(memory?.confidence ?? 0.9);
    setPinned(memory?.pinned ?? false);
    setErr(null);
  }, [open, memory]);

  async function save() {
    if (!subject.trim() || !content.trim()) throw new Error("Subject and content are required");
    if (memory) {
      const m = await api.updateMemory(memory.id, { kind, subject: subject.trim(), content: content.trim(), confidence, pinned });
      onSaved(m, false);
    } else {
      const m = await api.createMemory({ kind, subject: subject.trim(), content: content.trim(), confidence, pinned, source: "user" });
      onSaved(m, true);
    }
    onClose();
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={memory ? "Edit memory" : "Add memory"}
      subtitle={memory ? `${memory.source} · created ${fmtDateTime(memory.createdAt)}` : "Something JARVIS should always know."}
      footer={
        <div className="flex items-center justify-between gap-2">
          {err ? <span className="truncate text-xs text-red-300">{err}</span> : <span />}
          <div className="flex gap-2">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <AsyncButton onClick={save} onError={setErr} disabled={!subject.trim() || !content.trim()}>
              <Save size={14} className="mr-1 inline" /> {memory ? "Save" : "Remember"}
            </AsyncButton>
          </div>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        <div>
          <Label>Kind</Label>
          <Segmented value={kind} onChange={setKind} size="sm" options={MEMORY_KINDS.map((k) => ({ value: k, label: k }))} />
        </div>
        <div>
          <Label>Subject</Label>
          <Input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Beni's timezone" maxLength={200} />
        </div>
        <div>
          <Label>Content</Label>
          <Textarea rows={5} value={content} onChange={(e) => setContent(e.target.value)} placeholder="America/New_York; prefers morning briefings before 8am." maxLength={4000} />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label>Confidence ({Math.round(confidence * 100)}%)</Label>
            <input type="range" min={0} max={1} step={0.05} value={confidence} onChange={(e) => setConfidence(Number(e.target.value))} className="w-full accent-indigo-500" aria-label="Confidence" />
          </div>
          <label className="flex items-center gap-2 self-end text-sm text-zinc-300">
            <input type="checkbox" checked={pinned} onChange={(e) => setPinned(e.target.checked)} className="accent-indigo-500" /> Pinned (always in context)
          </label>
        </div>
      </div>
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// Knowledge tab (roadmap 3): sources + ingest, hybrid search, entities, dreams
// ---------------------------------------------------------------------------

const ENTITY_TONE: Record<EntityKind, "emerald" | "sky" | "violet" | "amber" | "zinc"> = {
  person: "emerald",
  project: "sky",
  org: "violet",
  place: "amber",
  thing: "zinc",
};

const SOURCE_TONE: Record<string, "indigo" | "violet" | "emerald" | "sky" | "amber" | "zinc" | "blue"> = {
  gmail: "amber",
  gcal: "sky",
  crm: "emerald",
  repos: "violet",
  documents: "blue",
  conversations: "indigo",
  health: "emerald",
  memories: "zinc",
};

function KnowledgeTab({ flash }: { flash: (msg: string, kind?: "err") => void }) {
  const stats = useAsync<KnowledgeStats>(() => api.knowledgeStats(), []);
  const sources = useAsync<KnowledgeSourceInfo[]>(() => api.knowledgeSources(), []);
  const dreams = useAsync<DreamRun[]>(() => api.knowledgeDreams(10), []);
  const [kq, setKq] = useState("");
  const dkq = useDebounced(kq.trim(), 300);
  const [sourceFilter, setSourceFilter] = useState("");
  const results = useAsync<KnowledgeHit[]>(() => (dkq ? api.knowledgeSearch(dkq, { sources: sourceFilter ? [sourceFilter] : undefined, limit: 12 }) : Promise.resolve([])), [dkq, sourceFilter]);
  const [eq, setEq] = useState("");
  const deq = useDebounced(eq.trim(), 300);
  const [ekind, setEkind] = useState<EntityKind | "">("");
  const entities = useAsync<KnowledgeEntity[]>(() => api.knowledgeEntities({ q: deq || undefined, kind: ekind, limit: 60 }), [deq, ekind]);
  const [openEntity, setOpenEntity] = useState<string | null>(null);
  const lookup = useAsync<EntityLookupResult | null>(() => (openEntity ? api.knowledgeEntity(openEntity) : Promise.resolve(null)), [openEntity]);

  const refreshAll = () => {
    stats.refresh();
    sources.refresh();
    dreams.refresh();
    entities.refresh();
  };

  async function ingest(source?: string) {
    const r = await api.knowledgeIngest(source ? { source, full: true } : { full: true });
    const errs = r.sources.filter((s) => s.error);
    const ins = r.sources.reduce((n, s) => n + s.inserted + s.updated, 0);
    flash(errs.length && errs.length === r.sources.length ? `${errs[0]!.source}: ${errs[0]!.error}` : `Ingested ${ins} doc${ins === 1 ? "" : "s"}, ${r.embedded} embedded${errs.length ? ` (${errs.length} source${errs.length === 1 ? "" : "s"} skipped)` : ""}`, errs.length === r.sources.length ? "err" : undefined);
    refreshAll();
  }

  const embedder = stats.data?.embedder;

  return (
    <div className="flex flex-col gap-6">
      {/* Stats row */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Chunks indexed" value={stats.data?.chunks ?? 0} />
        <Stat label="Embedded" value={stats.data?.embedded ?? 0} accent="text-violet-300" />
        <Stat label="Entities" value={stats.data?.entities ?? 0} accent="text-emerald-300" />
        <Card className="p-4">
          <div className="text-sm font-medium text-zinc-200">{stats.data?.lastDreamAt ? timeAgo(stats.data.lastDreamAt) : "never"}</div>
          <div className="mt-1 text-xs text-zinc-400">Last dream</div>
        </Card>
      </div>
      {embedder && (
        <div className="-mt-3 flex flex-wrap gap-x-3 text-[11px] text-zinc-500">
          <span>
            embeddings: {embedder.model} {embedder.ready ? `ready${embedder.loadMs ? ` (${embedder.loadMs} ms)` : ""}` : embedder.loading ? "loading…" : embedder.error ? `failed — ${embedder.error}` : "loads on first use"}
          </span>
          <span>{stats.data?.fts ? "FTS5" : "LIKE"} full-text</span>
          <span>{stats.data?.relations ?? 0} relations</span>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="flex flex-col gap-6 lg:col-span-2">
          {/* Search */}
          <div>
            <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="relative flex-1">
                <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" />
                <Input value={kq} onChange={(e) => setKq(e.target.value)} placeholder="Search knowledge (hybrid: full-text + semantic)…" className="pl-9" aria-label="Search knowledge" />
                {kq && (
                  <button onClick={() => setKq("")} aria-label="Clear" className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-200">
                    <X size={14} />
                  </button>
                )}
              </div>
              <Select value={sourceFilter} onChange={(e) => setSourceFilter(e.target.value)} className="sm:w-44" aria-label="Source">
                <option value="">All sources</option>
                {(sources.data ?? []).map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </Select>
            </div>
            {results.error && <ErrorBox onRetry={() => results.refresh(false)}>{results.error}</ErrorBox>}
            {dkq && results.loading && !results.data ? (
              <LoadingRows n={3} h="h-16" />
            ) : dkq && (results.data?.length ?? 0) === 0 ? (
              <Empty>No knowledge matches.</Empty>
            ) : (
              <div className="flex flex-col gap-2">
                {(results.data ?? []).map((h) => (
                  <Card key={h.id} className="p-3.5">
                    <div className="flex items-start gap-3">
                      <div className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-white/5 text-zinc-400">
                        <FileText size={15} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-sm font-medium text-zinc-100">{h.title}</span>
                          <Pill tone={SOURCE_TONE[h.source] ?? "zinc"}>{h.source}</Pill>
                          <Pill tone="zinc" title="rankers that found this">
                            {h.via.join("+")}
                          </Pill>
                        </div>
                        <p className="mt-1 text-sm text-zinc-300">{h.snippet}</p>
                        <div className="mt-1.5 flex flex-wrap gap-x-3 text-[10px] text-zinc-500">
                          <span className="truncate" title={h.sourceRef}>
                            {h.sourceRef.length > 60 ? `…${h.sourceRef.slice(-58)}` : h.sourceRef}
                          </span>
                          <span title={fmtDateTime(h.updatedAt)}>{timeAgo(h.updatedAt)}</span>
                          <span>chunk {h.chunkIndex + 1}</span>
                        </div>
                      </div>
                    </div>
                  </Card>
                ))}
              </div>
            )}
          </div>

          {/* Entities */}
          <div>
            <SectionTitle>
              <span className="inline-flex items-center gap-1.5">
                <Network size={14} /> Entities
              </span>
            </SectionTitle>
            <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center">
              <Input value={eq} onChange={(e) => setEq(e.target.value)} placeholder="Filter people, projects, orgs…" aria-label="Filter entities" className="flex-1" />
              <Select value={ekind} onChange={(e) => setEkind(e.target.value as EntityKind | "")} className="sm:w-36" aria-label="Entity kind">
                <option value="">All kinds</option>
                {ENTITY_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </Select>
            </div>
            {entities.error && <ErrorBox onRetry={() => entities.refresh(false)}>{entities.error}</ErrorBox>}
            {entities.loading && !entities.data ? (
              <LoadingRows n={3} h="h-10" />
            ) : (entities.data?.length ?? 0) === 0 ? (
              <Empty>{deq || ekind ? "No entities match." : "No entities yet. They are extracted from new knowledge after each ingest."}</Empty>
            ) : (
              <div className="flex flex-wrap gap-2">
                {(entities.data ?? []).map((e) => (
                  <button key={e.id} onClick={() => setOpenEntity(e.id)} className="flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-left text-sm text-zinc-200 transition hover:bg-white/10" title={e.summary || e.name}>
                    <span className="font-medium">{e.name}</span>
                    <Pill tone={ENTITY_TONE[e.kind] ?? "zinc"}>{e.kind}</Pill>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Sources + dreams */}
        <div className="flex flex-col gap-6">
          <div>
            <SectionTitle
              action={
                <AsyncButton variant="ghost" size="sm" title="Ingest every source now (full pass)" onClick={() => ingest()} onError={(m) => flash(m, "err")}>
                  <RefreshCw size={13} className="mr-1 inline" /> Ingest all
                </AsyncButton>
              }
            >
              <span className="inline-flex items-center gap-1.5">
                <Library size={14} /> Sources
              </span>
            </SectionTitle>
            {sources.error && <ErrorBox onRetry={() => sources.refresh(false)}>{sources.error}</ErrorBox>}
            {sources.loading && !sources.data ? (
              <LoadingRows n={4} h="h-14" />
            ) : (
              <div className="flex flex-col gap-2">
                {(sources.data ?? []).map((s) => (
                  <Card key={s.id} className="p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-medium text-zinc-100">{s.label}</span>
                          <StatePill state={s.status.state} />
                          {s.running && <Pill tone="indigo" live>running</Pill>}
                        </div>
                        <div className="mt-1 flex flex-wrap gap-x-3 text-[10px] text-zinc-500">
                          <span>{s.docs} docs</span>
                          <span>{s.chunks} chunks</span>
                          {s.chunks > 0 && s.embedded < s.chunks && <span className="text-amber-300">{s.chunks - s.embedded} to embed</span>}
                          <span title={s.lastIngestAt ? fmtDateTime(s.lastIngestAt) : undefined}>{s.lastIngestAt ? `ingested ${timeAgo(s.lastIngestAt)}` : "never ingested"}</span>
                          <span>{s.cheap ? "hourly" : "nightly"}</span>
                        </div>
                        {s.status.detail && <div className="mt-1 truncate text-[10px] text-zinc-500" title={s.status.detail}>{s.status.detail}</div>}
                        {s.lastIngest?.error && <div className="mt-1 truncate text-[10px] text-red-300" title={s.lastIngest.error}>{s.lastIngest.error}</div>}
                      </div>
                      <AsyncButton variant="ghost" size="sm" title={`Ingest ${s.label} now`} onClick={() => ingest(s.id)} onError={(m) => flash(m, "err")} disabled={s.running}>
                        <RefreshCw size={13} />
                      </AsyncButton>
                    </div>
                  </Card>
                ))}
              </div>
            )}
          </div>

          <div>
            <SectionTitle
              action={
                <AsyncButton
                  variant="ghost"
                  size="sm"
                  title="Consolidate the day now: facts, merges, decay, briefs, profile"
                  onClick={async () => {
                    const r = await api.knowledgeDream();
                    const st = r.stats;
                    flash(`Dream done: +${st.factsInserted ?? 0} facts, ${st.memoriesMerged ?? 0} merged, ${st.briefsWritten ?? 0} briefs`);
                    refreshAll();
                  }}
                  onError={(m) => flash(m, "err")}
                >
                  <Moon size={13} className="mr-1 inline" /> Dream now
                </AsyncButton>
              }
            >
              <span className="inline-flex items-center gap-1.5">
                <Moon size={14} /> Dreams
              </span>
            </SectionTitle>
            {dreams.error && <ErrorBox onRetry={() => dreams.refresh(false)}>{dreams.error}</ErrorBox>}
            {dreams.loading && !dreams.data ? (
              <LoadingRows n={2} h="h-12" />
            ) : (dreams.data?.length ?? 0) === 0 ? (
              <Empty>No dreams yet. JARVIS dreams nightly at 03:30.</Empty>
            ) : (
              <div className="flex flex-col gap-2">
                {(dreams.data ?? []).map((d) => (
                  <Card key={d.id} className="p-3">
                    <div className="flex items-center justify-between text-xs text-zinc-300">
                      <span title={fmtDateTime(d.startedAt)}>{timeAgo(d.startedAt)}</span>
                      <span className="text-[10px] text-zinc-500">
                        {d.finishedAt ? `${Math.round((d.stats.durationMs ?? d.finishedAt - d.startedAt) / 1000)}s` : "running…"}
                        {d.stats.provider ? ` · ${d.stats.provider}` : " · no model"}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-3 text-[10px] text-zinc-500">
                      <span>{d.stats.conversationsRead ?? 0} conv</span>
                      <span>+{d.stats.factsInserted ?? 0} facts</span>
                      <span>{d.stats.memoriesMerged ?? 0} merged</span>
                      <span>{d.stats.memoriesDecayed ?? 0} decayed</span>
                      <span>{d.stats.briefsWritten ?? 0} briefs</span>
                      {d.stats.profileRefreshed && <span className="text-emerald-300">profile</span>}
                    </div>
                    {d.notes && (
                      <div className="mt-1 truncate text-[10px] text-amber-300/80" title={d.notes}>
                        {d.notes.split("\n")[0]}
                      </div>
                    )}
                  </Card>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <Drawer open={!!openEntity} onClose={() => setOpenEntity(null)} title={lookup.data?.entity.name ?? "Entity"} subtitle={lookup.data ? `${lookup.data.entity.kind}${lookup.data.entity.aliases.length ? ` · aka ${lookup.data.entity.aliases.join(", ")}` : ""}` : undefined}>
        {lookup.loading && !lookup.data ? (
          <LoadingRows n={4} h="h-6" />
        ) : lookup.error ? (
          <ErrorBox onRetry={() => lookup.refresh(false)}>{lookup.error}</ErrorBox>
        ) : lookup.data ? (
          <div className="flex flex-col gap-4 text-sm">
            <p className="text-zinc-200">{lookup.data.entity.summary || <span className="text-zinc-500">No summary yet.</span>}</p>
            {lookup.data.relations.length > 0 && (
              <div>
                <Label>Relations</Label>
                <ul className="mt-1 flex flex-col gap-1 text-zinc-300">
                  {lookup.data.relations.map(({ relation, other }) => {
                    const outgoing = relation.fromId === lookup.data!.entity.id;
                    return (
                      <li key={relation.id} className="text-xs">
                        <span className="text-zinc-500">{outgoing ? lookup.data!.entity.name : other?.name ?? "?"}</span> <span className="text-indigo-300">{relation.kind.replace(/_/g, " ")}</span>{" "}
                        <button className="text-zinc-200 underline-offset-2 hover:underline" onClick={() => other && setOpenEntity(other.id)}>
                          {outgoing ? other?.name ?? "?" : lookup.data!.entity.name}
                        </button>
                        {relation.note && <span className="text-zinc-500"> — {relation.note}</span>}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {lookup.data.memories.length > 0 && (
              <div>
                <Label>Memories</Label>
                <ul className="mt-1 flex flex-col gap-1 text-xs text-zinc-300">
                  {lookup.data.memories.map((m) => (
                    <li key={m.id}>
                      <span className="text-zinc-500">[{m.kind}]</span> <span className="font-medium">{m.subject}</span>: {m.content}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {lookup.data.knowledge.length > 0 && (
              <div>
                <Label>Knowledge</Label>
                <ul className="mt-1 flex flex-col gap-1.5 text-xs text-zinc-300">
                  {lookup.data.knowledge.map((h) => (
                    <li key={h.id}>
                      <Pill tone={SOURCE_TONE[h.source] ?? "zinc"}>{h.source}</Pill> <span className="font-medium">{h.title}</span>
                      <div className="text-zinc-400">{h.text}</div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="flex justify-end">
              <AsyncButton
                variant="danger"
                size="sm"
                onClick={async () => {
                  if (!confirm(`Delete entity "${lookup.data!.entity.name}" and its relations?`)) return;
                  await api.deleteKnowledgeEntity(lookup.data!.entity.id);
                  setOpenEntity(null);
                  entities.refresh();
                  stats.refresh();
                  flash("Entity deleted");
                }}
                onError={(m) => flash(m, "err")}
              >
                <Trash2 size={13} className="mr-1 inline" /> Delete entity
              </AsyncButton>
            </div>
          </div>
        ) : null}
      </Drawer>
    </div>
  );
}
