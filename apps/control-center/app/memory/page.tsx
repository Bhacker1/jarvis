"use client";
import { useEffect, useMemo, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Brain, Search, Pin, PinOff, Pencil, Archive, ArchiveRestore, Trash2, Plus, Save, User, Sparkles, X } from "lucide-react";
import type { Memory, MemoryKind, MemoryProfile, MemoryStats } from "@jarvis/shared";
import { MEMORY_KINDS } from "@jarvis/shared";
import { api } from "@/lib/api";
import { Card, PageTitle, Button, Input, Select, Label, Empty, Textarea, cn } from "@/components/ui";
import { Pill, Drawer, ErrorBox, LoadingRows, SectionTitle, AsyncButton, useAsync, useFlash, fmtDateTime, Segmented } from "@/components/mk2";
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

export default function MemoryPage() {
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
            <Button size="sm" onClick={() => setAdding(true)}>
              <Plus size={15} className="sm:mr-1" />
              <span className="hidden sm:inline">Add memory</span>
            </Button>
          </div>
        }
      />

      {/* Stats row */}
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
