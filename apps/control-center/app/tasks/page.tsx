"use client";
import { useEffect, useState } from "react";
import { Plus, Check, Trash2, Pencil } from "lucide-react";
import type { Task } from "@jarvis/shared";
import { api } from "@/lib/api";
import { PageTitle, Empty } from "@/components/ui";
import { Button, Input, Label, Row, cn } from "@/components/primitives";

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
    <div className="mx-auto max-w-2xl min-w-0">
      <PageTitle title="Tasks" subtitle="Your daily command list. JARVIS can add tasks from chat and jobs." />

      <form onSubmit={add} className="mb-4 flex min-w-0 gap-2">
        <label htmlFor="new-task" className="sr-only">
          New task
        </label>
        <Input id="new-task" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Add a task…" />
        <Button type="submit" variant="primary" iconOnly aria-label="Add task" icon={<Plus size={16} strokeWidth={1.5} aria-hidden />} />
      </form>
      {err && (
        <div role="alert" className="mb-4 flex min-w-0 gap-3 border border-signal px-3 py-2 text-[13px] text-fg">
          <span className="label shrink-0 text-signal">[FAILED]</span>
          <span className="min-w-0 break-words">{err}</span>
        </div>
      )}

      {open.length === 0 && done.length === 0 && <Empty>No tasks yet.</Empty>}

      {open.length > 0 && (
        <ul className="border-t border-rule">
          {open.map((t) => (
            <TaskRow key={t.id} t={t} onToggle={() => toggle(t)} onDelete={() => remove(t)} onRename={(v) => rename(t, v)} />
          ))}
        </ul>
      )}

      {done.length > 0 && (
        <>
          <Label as="h2" className="mb-2 mt-8 text-fg-3">
            Done <span className="num">({done.length})</span>
          </Label>
          <ul className="border-t border-rule">
            {done.map((t) => (
              <TaskRow key={t.id} t={t} onToggle={() => toggle(t)} onDelete={() => remove(t)} onRename={(v) => rename(t, v)} />
            ))}
          </ul>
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
    <Row as="li" className="gap-3">
      <button
        type="button"
        role="checkbox"
        aria-checked={done}
        aria-label={done ? `Mark "${t.title}" as not done` : `Mark "${t.title}" as done`}
        onClick={onToggle}
        className={cn(
          "grid h-4 w-4 shrink-0 place-items-center border transition-state",
          done ? "border-fg bg-fg text-bg" : "border-rule-strong hover:border-fg-3",
        )}
      >
        {done && <Check size={12} strokeWidth={2} aria-hidden />}
      </button>

      {editing ? (
        <Input
          autoFocus
          aria-label="Task title"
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
          className="h-7 flex-1"
        />
      ) : (
        <span className={cn("min-w-0 flex-1 break-words py-2 text-[13px]", done ? "text-fg-3 line-through" : "text-fg")}>
          {t.title}
        </span>
      )}

      {!editing && (
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={`Edit "${t.title}"`}
          title="Edit"
          icon={<Pencil size={14} strokeWidth={1.5} aria-hidden />}
          onClick={() => {
            setDraft(t.title);
            setEditing(true);
          }}
        />
      )}
      <Button
        variant="ghost"
        size="sm"
        iconOnly
        aria-label={`Delete "${t.title}"`}
        title="Delete"
        icon={<Trash2 size={14} strokeWidth={1.5} aria-hidden />}
        onClick={onDelete}
      />
    </Row>
  );
}
