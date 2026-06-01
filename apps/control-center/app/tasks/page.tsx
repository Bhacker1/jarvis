"use client";
import { useEffect, useState } from "react";
import { Plus, Check } from "lucide-react";
import type { Task } from "@jarvis/shared";
import { api } from "@/lib/api";
import { Card, PageTitle, Button, Input, Empty } from "@/components/ui";

export default function TasksPage() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [title, setTitle] = useState("");

  const load = () => api.tasks().then(setTasks).catch(() => {});
  useEffect(() => {
    load();
  }, []);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    await api.createTask({ title: title.trim() });
    setTitle("");
    load();
  }

  async function toggle(t: Task) {
    await api.updateTask(t.id, { status: t.status === "done" ? "todo" : "done" });
    load();
  }

  const open = tasks.filter((t) => t.status !== "done");
  const done = tasks.filter((t) => t.status === "done");

  return (
    <div className="mx-auto max-w-2xl">
      <PageTitle title="Tasks" subtitle="Your daily command list. JARVIS can add tasks from chat and jobs." />

      <form onSubmit={add} className="mb-6 flex gap-2">
        <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Add a task…" />
        <Button type="submit">
          <Plus size={16} />
        </Button>
      </form>

      {open.length === 0 && done.length === 0 && <Empty>No tasks yet.</Empty>}

      <div className="flex flex-col gap-2">
        {open.map((t) => (
          <TaskRow key={t.id} t={t} onToggle={() => toggle(t)} />
        ))}
      </div>

      {done.length > 0 && (
        <>
          <div className="mb-2 mt-6 text-xs font-semibold uppercase tracking-wider text-zinc-500">
            Done ({done.length})
          </div>
          <div className="flex flex-col gap-2 opacity-60">
            {done.map((t) => (
              <TaskRow key={t.id} t={t} onToggle={() => toggle(t)} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function TaskRow({ t, onToggle }: { t: Task; onToggle: () => void }) {
  const done = t.status === "done";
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
      <span className={`text-sm ${done ? "text-zinc-500 line-through" : "text-zinc-100"}`}>{t.title}</span>
    </Card>
  );
}
