"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { RefreshCw, Rocket, FolderGit2 } from "lucide-react";
import type { Job, Project } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useGlobal } from "@/lib/ws";
import {
  Card,
  PageTitle,
  StatusPill,
  Button,
  Input,
  Textarea,
  Select,
  Label,
  Badge,
  Empty,
  Spinner,
} from "@/components/ui";
import { timeAgo } from "@/lib/format";

const MODELS = [
  { value: "", label: "Default (inherit)" },
  { value: "claude-opus-4-8", label: "Opus 4.8" },
  { value: "claude-sonnet-4-6", label: "Sonnet 4.6" },
  { value: "claude-haiku-4-5-20251001", label: "Haiku 4.5" },
];

export default function CodePage() {
  const router = useRouter();
  const [projects, setProjects] = useState<Project[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [projectId, setProjectId] = useState("");
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState("");
  const [permissionMode, setPermissionMode] = useState("bypassPermissions");
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [err, setErr] = useState("");

  const refresh = useCallback(() => {
    api.projects().then(setProjects).catch(() => {});
    api.jobs().then(setJobs).catch(() => {});
  }, []);

  useEffect(() => refresh(), [refresh]);
  useGlobal(() => api.jobs().then(setJobs).catch(() => {}));

  // Seed the form from the saved defaults (Settings).
  useEffect(() => {
    api
      .settings()
      .then((s) => {
        setModel(s.defaultModel ?? "");
        setPermissionMode(s.defaultPermissionMode || "bypassPermissions");
      })
      .catch(() => {});
  }, []);

  async function scan() {
    setScanning(true);
    try {
      setProjects(await api.scanProjects());
    } finally {
      setScanning(false);
    }
  }

  async function launch(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    if (!projectId || !title.trim() || !prompt.trim()) {
      setErr("Project, title, and prompt are required.");
      return;
    }
    setBusy(true);
    try {
      const job = await api.createJob({
        projectId,
        title: title.trim(),
        prompt: prompt.trim(),
        model: model || undefined,
        permissionMode: permissionMode as any,
      });
      router.push(`/code/detail/?id=${job.id}`);
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-5xl">
      <PageTitle
        title="Claude Code"
        subtitle="Launch autonomous coding agents on your repos. Each runs in an isolated git worktree."
        action={
          <Button variant="ghost" size="sm" onClick={scan}>
            {scanning ? <Spinner /> : <RefreshCw size={14} />}
            <span className="ml-1.5">Rescan repos</span>
          </Button>
        }
      />

      <div className="grid gap-6 lg:grid-cols-5">
        {/* Launch form */}
        <Card className="lg:col-span-2">
          <form onSubmit={launch} className="flex flex-col gap-3">
            <div>
              <Label>Project</Label>
              <Select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                <option value="">Select a repository…</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} {p.defaultBranch ? `(${p.defaultBranch})` : ""}
                  </option>
                ))}
              </Select>
              <div className="mt-1 flex items-center gap-1 text-[11px] text-zinc-500">
                <FolderGit2 size={12} /> {projects.length} repos discovered
              </div>
            </div>
            <div>
              <Label>Task title</Label>
              <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Add dark mode toggle" />
            </div>
            <div>
              <Label>Prompt</Label>
              <Textarea
                rows={5}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Describe what Claude Code should do…"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>Model</Label>
                <Select value={model} onChange={(e) => setModel(e.target.value)}>
                  {MODELS.map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <Label>Permissions</Label>
                <Select value={permissionMode} onChange={(e) => setPermissionMode(e.target.value)}>
                  <option value="bypassPermissions">Autonomous</option>
                  <option value="acceptEdits">Accept edits</option>
                  <option value="plan">Plan only</option>
                  <option value="default">Ask</option>
                </Select>
              </div>
            </div>
            {err && <div className="rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-300">{err}</div>}
            <Button type="submit" disabled={busy} className="mt-1 flex items-center justify-center gap-2">
              {busy ? <Spinner /> : <Rocket size={16} />} Launch job
            </Button>
          </form>
        </Card>

        {/* Jobs list */}
        <div className="lg:col-span-3">
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-zinc-400">Jobs</h2>
          {jobs.length === 0 ? (
            <Empty>No jobs yet — launch your first one.</Empty>
          ) : (
            <div className="flex flex-col gap-2">
              {jobs.map((j) => (
                <Link key={j.id} href={`/code/detail/?id=${j.id}`}>
                  <Card className="flex items-center justify-between gap-3 p-4 transition hover:border-white/20">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-zinc-100">{j.title}</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
                        <Badge>{j.projectName ?? "project"}</Badge>
                        <span>{timeAgo(j.createdAt)}</span>
                        {j.review && (
                          <span className={j.review === "approved" ? "text-emerald-400" : "text-zinc-500"}>
                            · {j.review}
                          </span>
                        )}
                      </div>
                    </div>
                    <StatusPill status={j.status} />
                  </Card>
                </Link>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
