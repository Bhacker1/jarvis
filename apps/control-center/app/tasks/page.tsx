"use client";
import { useEffect, useState } from "react";
import { Plus, Check, Trash2, Pencil } from "lucide-react";
import type { Task } from "@jarvis/shared";
import { api } from "@/lib/api";
import { Card, PageTitle, Button, Input, Empty } from "@/components/ui";

export default function TasksPage() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [title, setTitle] = useState("");
  const [err, setErr] = useState("");

  const load = () => api.tasks().then(setTasks).catch(() => {});
  useEffect(() => {
    load();
  }, []);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    setErr("");
    try {
      await api.createTask({ title: title.trim() });
      setTitle("");
      load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function toggle(t: Task) {
    await api.updateTask(t.id, { status: t.status === "done" ? "todo" : "done" }).catch(() => {});
    load();
  }
  async function remove(t: Task) {
    await api.deleteTask(t.id).catch(() => {});
    load();
  }
  async function rename(t: Task, newTitle: string) {
    if (newTitle.trim() && newTitle !== t.title) await api.updateTask(t.id, { title: newTitle.trim() }).catch(() => {});
    load();
  }

  const open = tasks.filter((t) => t.status !== "done");
  const done = tasks.filter((t) => t.status === "done");

  return (
    <div className="mx-auto max-w-2xl">
      <PageTitle title="Tasks" subtitle="Your daily command list. JARVIS can add tasks from chat and jobs." />

      <form onSubmit={add} className="mb-2 flex gap-2">
        <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Add a task…" />
        <Button type="submit">
          <Plus size={16} />
        </Button>
      </form>
      {err && <div className="mb-4 rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-300">{err}</div>}

      {open.length === 0 && done.length === 0 && <Empty>No tasks yet.</Empty>}

      <div className="flex flex-col gap-2">
        {open.map((t) => (
          <TaskRow key={t.id} t={t} onToggle={() => toggle(t)} onDelete={() => remove(t)} onRename={(v) => rename(t, v)} />
        ))}
      </div>

      {done.length > 0 && (
        <>
          <div className="mb-2 mt-6 text-xs font-semibold uppercase tracking-wider text-zinc-500">
            Done ({done.length})
          </div>
          <div className="flex flex-col gap-2 opacity-60">
            {done.map((t) => (
              <TaskRow key={t.id} t={t} onToggle={() => toggle(t)} onDelete={() => remove(t)} onRename={(v) => rename(t, v)} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function TaskRow({
  t,
  onToggle,
  onDelete,
  onRename,
}: {
  t: Task;
  onToggle: () => void;
  onDelete: () => void;
  onRename: (v: string) => void;
}) {
  const done = t.status === "done";
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(t.title);

  return (
    <Card className="flex items-center gap-3 p-3.5">
      <button
        onClick={onToggle}
        className={`grid h-5 w-5 shrink-0 place-items-center rounded-md border transition ${
          done ? "border-emerald-400 bg-emerald-500/80" : "border-white/20 hover:border-white/40"
        }`}
      >
        {done && <Check size={13} className="text-white" />}
      </button>

      {editing ? (
        <Input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            setEditing(false);
            onRename(draft);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              setEditing(false);
              onRename(draft);
            }
            if (e.key === "Escape") {
              setEditing(false);
              setDraft(t.title);
            }
          }}
          className="h-7 py-0 text-sm"
        />
      ) : (
        <span className={`flex-1 text-sm ${done ? "text-zinc-500 line-through" : "text-zinc-100"}`}>{t.title}</span>
      )}

      {!editing && (
        <button
          onClick={() => {
            setDraft(t.title);
            setEditing(true);
          }}
          className="text-zinc-600 hover:text-zinc-300"
          title="Edit"
        >
          <Pencil size={14} />
        </button>
      )}
      <button onClick={onDelete} className="text-zinc-600 hover:text-red-400" title="Delete">
        <Trash2 size={14} />
      </button>
    </Card>
  );
}
