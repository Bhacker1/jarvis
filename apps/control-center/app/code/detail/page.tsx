"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  Send,
  Ban,
  Check,
  X,
  Wrench,
  FileDiff,
  ChevronRight,
} from "lucide-react";
import type { Job, JobDiffFile, JobEvent } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useChannelEvents } from "@/lib/ws";
import { Card, StatusPill, Button, Input, Badge, Spinner } from "@/components/ui";
import { duration, money } from "@/lib/format";

export default function JobDetailPage() {
  const [id, setId] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [diffs, setDiffs] = useState<JobDiffFile[]>([]);
  const [replyText, setReplyText] = useState("");
  const [acting, setActing] = useState(false);
  const events = useChannelEvents(id);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setId(new URLSearchParams(window.location.search).get("id"));
  }, []);

  const loadDetail = useCallback(() => {
    if (!id) return;
    api
      .job(id)
      .then((d) => {
        setJob(d.job);
        setDiffs(d.diffs);
      })
      .catch(() => {});
  }, [id]);

  useEffect(() => loadDetail(), [loadDetail]);

  // Refresh job/diff metadata when a turn ends.
  useEffect(() => {
    const last = events[events.length - 1];
    if (last && (last.type === "status" || last.type === "result")) loadDetail();
  }, [events, loadDetail]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [events.length]);

  const running = job?.status === "running" || job?.status === "queued";
  const finished = job?.status === "succeeded" || job?.status === "failed";
  const canReview = finished && !!job?.branch && !job?.review;

  async function act(fn: () => Promise<unknown>) {
    setActing(true);
    try {
      await fn();
      loadDetail();
    } finally {
      setActing(false);
    }
  }

  async function reply(e: React.FormEvent) {
    e.preventDefault();
    if (!id || !replyText.trim()) return;
    const text = replyText.trim();
    setReplyText("");
    await api.jobInput(id, text).catch(() => {});
    loadDetail();
  }

  if (!id) return <div className="p-8 text-zinc-500">No job selected.</div>;

  return (
    <div className="mx-auto max-w-4xl">
      <Link href="/code" className="mb-4 inline-flex items-center gap-1.5 text-sm text-zinc-400 hover:text-zinc-200">
        <ArrowLeft size={15} /> All jobs
      </Link>

      <Card className="mb-5">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="truncate text-xl font-semibold text-white">{job?.title ?? "Job"}</h1>
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
              {job?.projectName && <Badge>{job.projectName}</Badge>}
              {job?.branch && <span className="mono">{job.branch}</span>}
              {job?.numTurns ? <span>· {job.numTurns} turns</span> : null}
              {job?.totalCostUsd != null && <span>· {money(job.totalCostUsd)}</span>}
              {job?.startedAt && <span>· {duration(job.startedAt, job.finishedAt)}</span>}
            </div>
          </div>
          {job && <StatusPill status={job.status} />}
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          {running && (
            <Button variant="danger" size="sm" disabled={acting} onClick={() => act(() => api.cancelJob(id))}>
              <Ban size={14} className="mr-1.5 inline" /> Cancel
            </Button>
          )}
          {canReview && (
            <>
              <Button variant="success" size="sm" disabled={acting} onClick={() => act(() => api.approveJob(id))}>
                <Check size={14} className="mr-1.5 inline" /> Approve & merge
              </Button>
              <Button variant="ghost" size="sm" disabled={acting} onClick={() => act(() => api.rejectJob(id))}>
                <X size={14} className="mr-1.5 inline" /> Reject
              </Button>
            </>
          )}
          {job?.review && (
            <Badge className={job.review === "approved" ? "text-emerald-300" : "text-zinc-400"}>
              {job.review === "approved" ? "✓ merged" : "rejected"}
            </Badge>
          )}
        </div>
      </Card>

      {/* Transcript */}
      <div className="mb-3 text-sm font-semibold uppercase tracking-wider text-zinc-400">Transcript</div>
      <div className="flex flex-col gap-2.5">
        {events.length === 0 && (
          <div className="flex items-center gap-2 text-sm text-zinc-500">
            <Spinner /> waiting for events…
          </div>
        )}
        {events.map((ev) => (
          <EventRow key={ev.seq} ev={ev} />
        ))}
        <div ref={endRef} />
      </div>

      {/* Reply box */}
      {job && !running && (
        <form onSubmit={reply} className="sticky bottom-20 mt-5 md:bottom-4">
          <Card className="flex items-center gap-2 p-2.5">
            <Input
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              placeholder="Reply to continue this session…"
            />
            <Button type="submit" disabled={!replyText.trim()}>
              <Send size={16} />
            </Button>
          </Card>
        </form>
      )}

      {/* Diff */}
      {diffs.length > 0 && <DiffViewer files={diffs} />}
    </div>
  );
}

function EventRow({ ev }: { ev: JobEvent }) {
  const p = ev.payload ?? {};
  switch (ev.type) {
    case "notification":
      if (p.kind === "turn_start")
        return (
          <div className="self-end max-w-[85%] rounded-2xl rounded-br-sm bg-indigo-500/20 px-4 py-2.5 text-sm text-indigo-100">
            {p.text}
          </div>
        );
      return null;
    case "assistant":
      return (
        <div className="max-w-[90%] whitespace-pre-wrap rounded-2xl rounded-bl-sm bg-white/5 px-4 py-2.5 text-sm text-zinc-100">
          {p.text}
        </div>
      );
    case "tool_use":
      return (
        <div className="flex items-center gap-2 px-1 text-xs text-zinc-400">
          <Wrench size={13} className="text-violet-300" />
          <span className="font-medium text-violet-200">{p.name}</span>
          <span className="mono truncate text-zinc-500">{summarizeToolInput(p.input)}</span>
        </div>
      );
    case "tool_result":
      return (
        <div className="mono ml-5 max-w-[90%] truncate rounded-lg bg-black/30 px-3 py-1.5 text-xs text-zinc-500">
          {String(typeof p.content === "string" ? p.content : JSON.stringify(p.content)).slice(0, 160)}
        </div>
      );
    case "result":
      return (
        <div className="my-1 text-center text-xs text-zinc-500">
          — turn complete · {p.numTurns} turns · {money(p.totalCostUsd)} —
        </div>
      );
    case "status":
      return null;
    case "error":
      return (
        <div className="rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {p.message || p.stderr || "error"}
        </div>
      );
    case "system":
      if (p.subtype === "init")
        return (
          <div className="px-1 text-[11px] text-zinc-600">
            session started · {p.model} · {p.tools} tools
          </div>
        );
      if (p.note) return <div className="px-1 text-[11px] text-zinc-600">{p.note}</div>;
      return null;
    default:
      return null;
  }
}

function summarizeToolInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  return String(o.file_path ?? o.path ?? o.command ?? o.pattern ?? o.url ?? "").slice(0, 80);
}

function DiffViewer({ files }: { files: JobDiffFile[] }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const total = useMemo(
    () => files.reduce((a, f) => ({ add: a.add + f.additions, del: a.del + f.deletions }), { add: 0, del: 0 }),
    [files],
  );
  const toggle = (p: string) =>
    setOpen((s) => {
      const n = new Set(s);
      n.has(p) ? n.delete(p) : n.add(p);
      return n;
    });

  return (
    <div className="mt-8">
      <div className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-zinc-400">
        <FileDiff size={15} /> Changes
        <span className="font-normal normal-case text-zinc-500">
          {files.length} files · <span className="text-emerald-400">+{total.add}</span>{" "}
          <span className="text-red-400">-{total.del}</span>
        </span>
      </div>
      <div className="flex flex-col gap-2">
        {files.map((f) => (
          <Card key={f.filePath} className="overflow-hidden p-0">
            <button
              onClick={() => toggle(f.filePath)}
              className="flex w-full items-center gap-2 px-4 py-3 text-left text-sm hover:bg-white/5"
            >
              <ChevronRight
                size={15}
                className={`text-zinc-500 transition ${open.has(f.filePath) ? "rotate-90" : ""}`}
              />
              <span className="mono truncate text-zinc-200">{f.filePath}</span>
              <span className="ml-auto shrink-0 text-xs">
                <span className="text-emerald-400">+{f.additions}</span>{" "}
                <span className="text-red-400">-{f.deletions}</span>
              </span>
            </button>
            {open.has(f.filePath) && f.patch && (
              <pre className="mono overflow-x-auto border-t border-white/5 bg-black/40 px-4 py-3 text-xs leading-relaxed">
                {f.patch.split("\n").map((line, i) => (
                  <div
                    key={i}
                    className={
                      line.startsWith("+") && !line.startsWith("+++")
                        ? "text-emerald-300"
                        : line.startsWith("-") && !line.startsWith("---")
                          ? "text-red-300"
                          : line.startsWith("@@")
                            ? "text-cyan-300"
                            : "text-zinc-500"
                    }
                  >
                    {line || " "}
                  </div>
                ))}
              </pre>
            )}
          </Card>
        ))}
      </div>
    </div>
  );
}
