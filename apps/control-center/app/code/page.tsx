"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { RefreshCw, Rocket } from "lucide-react";
import { MODEL_CATALOG, type Job, type Project } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useGlobalEvents } from "@/lib/ws";
import { applyProgress } from "@/lib/job-progress";
import { JobProgress } from "@/components/JobProgress";
import { PageTitle, StatusPill, Empty } from "@/components/ui";
import { Button, Field, Input, Textarea, Select, Label, Tag, Spinner, cn } from "@/components/primitives";
import { timeAgo } from "@/lib/format";

const MODELS = [
  { value: "", label: "Default (inherit)" },
  ...MODEL_CATALOG.map((m) => ({ value: m.id, label: m.label })),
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
  // Progress ticks (~5 s) patch the list in place; only lifecycle events refetch it
  // (every job carries its full prompt, so refetching on each tick would be wasteful).
  useGlobalEvents(["job_created", "job_status", "job_progress"], (e) => {
    if (e.kind === "job_progress") {
      const items = e.data?.items;
      setJobs((prev) => {
        let changed = false;
        const next = prev.map((j) => {
          const p = applyProgress(j, items);
          if (p !== j) changed = true;
          return p;
        });
        return changed ? next : prev;
      });
      return;
    }
    api.jobs().then(setJobs).catch(() => {});
  });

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
    <div className="mx-auto max-w-5xl min-w-0">
      <PageTitle
        title="Claude Code"
        subtitle="Launch autonomous coding agents on your repos. Each runs in an isolated git worktree."
        action={
          <Button
            variant="secondary"
            size="sm"
            onClick={scan}
            disabled={scanning}
            icon={scanning ? <Spinner label="Scanning" /> : <RefreshCw size={14} strokeWidth={1.5} aria-hidden />}
          >
            Rescan repos
          </Button>
        }
      />

      <div className="grid min-w-0 gap-8 lg:grid-cols-5">
        {/* Launch form */}
        <section aria-labelledby="launch-heading" className="min-w-0 lg:col-span-2">
          <Label as="h2" id="launch-heading" className="mb-3 border-b border-rule pb-2 text-fg-2">
            New job
          </Label>
          <form onSubmit={launch} className="flex min-w-0 flex-col gap-4">
            <Field
              label="Project"
              hint={
                <>
                  <span className="num">{projects.length}</span> repos discovered
                </>
              }
            >
              {(f) => (
                <Select {...f} value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                  <option value="">Select a repository…</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} {p.defaultBranch ? `(${p.defaultBranch})` : ""}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Task title">
              {(f) => <Input {...f} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Add dark mode toggle" />}
            </Field>
            <Field label="Prompt">
              {(f) => (
                <Textarea
                  {...f}
                  rows={5}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder="Describe what Claude Code should do…"
                />
              )}
            </Field>
            <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Model">
                {(f) => (
                  <Select {...f} value={model} onChange={(e) => setModel(e.target.value)}>
                    {MODELS.map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.label}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <Field label="Permissions">
                {(f) => (
                  <Select {...f} value={permissionMode} onChange={(e) => setPermissionMode(e.target.value)}>
                    <option value="bypassPermissions">Autonomous</option>
                    <option value="acceptEdits">Accept edits</option>
                    <option value="plan">Plan only</option>
                    <option value="default">Ask</option>
                  </Select>
                )}
              </Field>
            </div>
            {err && (
              <div role="alert" className="flex min-w-0 gap-3 border border-signal px-3 py-2 text-[13px] text-fg">
                <span className="label shrink-0 text-danger">Failed</span>
                <span className="min-w-0 break-words">{err}</span>
              </div>
            )}
            <Button
              type="submit"
              variant="primary"
              disabled={busy}
              className="w-full"
              icon={busy ? <Spinner label="Launching" className="border-on-signal" /> : <Rocket size={16} strokeWidth={1.5} aria-hidden />}
            >
              Launch job
            </Button>
          </form>
        </section>

        {/* Jobs list */}
        <section aria-labelledby="jobs-heading" className="min-w-0 lg:col-span-3">
          <Label as="h2" id="jobs-heading" className="mb-3 border-b border-rule pb-2 text-fg-2">
            Jobs <span className="num text-fg-3">{jobs.length}</span>
          </Label>
          {jobs.length === 0 ? (
            <Empty>No jobs yet — launch your first one.</Empty>
          ) : (
            <ul className="min-w-0">
              {jobs.map((j) => (
                <li key={j.id} className="min-w-0 border-b border-rule">
                  <Link
                    href={`/code/detail/?id=${j.id}`}
                    className={cn(
                      "flex min-h-12 min-w-0 items-center justify-between gap-3 px-3 py-2 transition-state hover:bg-bg-1",
                      j.status === "failed" && "outline outline-1 -outline-offset-1 outline-signal",
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] text-fg">{j.title}</div>
                      <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
                        <Tag bare tone="default" className="max-w-[16rem]">
                          {j.projectName ?? "project"}
                        </Tag>
                        <span className="mono text-[11px] text-fg-3">{timeAgo(j.createdAt)}</span>
                        {j.review && <Tag tone={j.review === "approved" ? "default" : "muted"}>REVIEW:{j.review}</Tag>}
                      </div>
                      <JobProgress job={j} />
                    </div>
                    {/* Fixed-width slot so progress bars end at the same x whatever the pill says. */}
                    <div className="flex min-w-[5rem] shrink-0 justify-end">
                      <StatusPill status={j.status} />
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
