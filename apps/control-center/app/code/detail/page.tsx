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
import { useChannelEvents, useGlobalEvents } from "@/lib/ws";
import { applyProgress } from "@/lib/job-progress";
import { JobProgress } from "@/components/JobProgress";
import { StatusPill } from "@/components/ui";
import { Button, Input, Label, Tag, Spinner, cn } from "@/components/primitives";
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

  // Live progress estimate (~5 s); applyProgress returns the same object when nothing moved.
  useGlobalEvents(["job_progress"], (e) => setJob((j) => (j ? applyProgress(j, e.data?.items) : j)));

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

  if (!id) return <div className="p-8 text-[13px] text-fg-3">No job selected.</div>;

  return (
    <div className="mx-auto max-w-4xl min-w-0">
      <Link
        href="/code"
        className="label mb-4 inline-flex items-center gap-1.5 text-fg-2 transition-state hover:text-fg"
      >
        <ArrowLeft size={14} strokeWidth={1.5} aria-hidden /> All jobs
      </Link>

      <header
        className={cn(
          "mb-6 border-b border-rule pb-4",
          job?.status === "failed" && "outline outline-1 -outline-offset-1 outline-signal px-3 pt-3",
        )}
      >
        <div className="flex min-w-0 items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <h1 className="break-words text-[20px] font-semibold leading-[1.35] text-fg">{job?.title ?? "Job"}</h1>
            <div className="mono mt-1.5 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg-3">
              {job?.projectName && (
                <Tag bare tone="default" className="max-w-[16rem]">
                  {job.projectName}
                </Tag>
              )}
              {job?.branch && <span className="min-w-0 break-all text-fg-2">{job.branch}</span>}
              {job?.numTurns ? <span>{job.numTurns} TURNS</span> : null}
              {job?.totalCostUsd != null && <span>{money(job.totalCostUsd)}</span>}
              {job?.startedAt && <span>{duration(job.startedAt, job.finishedAt)}</span>}
            </div>
          </div>
          {job && <StatusPill status={job.status} />}
        </div>

        {job && <JobProgress job={job} variant="detail" />}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          {running && (
            <Button
              variant="danger"
              size="sm"
              disabled={acting}
              onClick={() => act(() => api.cancelJob(id))}
              icon={<Ban size={14} strokeWidth={1.5} aria-hidden />}
            >
              Cancel
            </Button>
          )}
          {canReview && (
            <>
              <Button
                variant="primary"
                size="sm"
                disabled={acting}
                onClick={() => act(() => api.approveJob(id))}
                icon={<Check size={14} strokeWidth={1.5} aria-hidden />}
              >
                Approve & merge
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={acting}
                onClick={() => act(() => api.rejectJob(id))}
                icon={<X size={14} strokeWidth={1.5} aria-hidden />}
              >
                Reject
              </Button>
            </>
          )}
          {job?.review && (
            <Tag tone={job.review === "approved" ? "strong" : "muted"}>{job.review === "approved" ? "MERGED" : "REJECTED"}</Tag>
          )}
        </div>
      </header>

      {/* Transcript */}
      <Label as="h2" className="mb-2 border-b border-rule pb-2 text-fg-2">
        Transcript
      </Label>
      <div className="flex min-w-0 flex-col" aria-live="polite">
        {events.length === 0 && (
          <div className="label flex items-center gap-2 py-3 text-fg-3">
            <Spinner label="Waiting for events" /> WAITING FOR EVENTS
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
          <div className="flex min-w-0 items-center gap-2 border border-rule-strong bg-bg p-2">
            <label htmlFor="job-reply" className="sr-only">
              Reply to continue this session
            </label>
            <Input
              id="job-reply"
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              placeholder="Reply to continue this session…"
            />
            <Button
              type="submit"
              variant="primary"
              iconOnly
              aria-label="Send reply"
              disabled={!replyText.trim()}
              icon={<Send size={16} strokeWidth={1.5} aria-hidden />}
            />
          </div>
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
          <div className="flex min-w-0 gap-3 border-b border-rule py-2.5">
            <span className="label w-12 shrink-0 text-fg-3">YOU</span>
            <div className="min-w-0 flex-1 whitespace-pre-wrap break-words border-l-2 border-fg pl-3 text-[13px] text-fg">
              {p.text}
            </div>
          </div>
        );
      return null;
    case "assistant":
      return (
        <div className="flex min-w-0 gap-3 border-b border-rule py-2.5">
          <span className="label w-12 shrink-0 text-fg-3">AGENT</span>
          <div className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[13px] text-fg">{p.text}</div>
        </div>
      );
    case "tool_use":
      return (
        <div className="flex min-w-0 items-center gap-3 py-1.5">
          <span className="w-12 shrink-0 text-fg-3">
            <Wrench size={14} strokeWidth={1.5} aria-label="Tool call" />
          </span>
          <span className="mono shrink-0 text-[11px] text-fg">{p.name}</span>
          <span className="mono min-w-0 truncate text-[11px] text-fg-3">{summarizeToolInput(p.input)}</span>
        </div>
      );
    case "tool_result":
      return (
        <div className="mono ml-[3.75rem] min-w-0 truncate border-l border-rule py-1 pl-3 text-[11px] text-fg-3">
          {String(typeof p.content === "string" ? p.content : JSON.stringify(p.content)).slice(0, 160)}
        </div>
      );
    case "result":
      return (
        <div className="label my-2 border-y border-rule py-1 text-center text-fg-3">
          TURN COMPLETE · <span className="num">{p.numTurns}</span> TURNS · <span className="num">{money(p.totalCostUsd)}</span>
        </div>
      );
    case "status":
      return null;
    case "error":
      return (
        <div role="alert" className="my-1 flex min-w-0 gap-3 border border-signal px-3 py-2 text-[13px] text-fg">
          <span className="label shrink-0 text-danger">Failed</span>
          <span className="mono min-w-0 whitespace-pre-wrap break-words text-[11px]">{p.message || p.stderr || "error"}</span>
        </div>
      );
    case "system":
      if (p.subtype === "init")
        return (
          <div className="mono py-1 text-[11px] text-fg-3">
            SESSION STARTED · {p.model} · <span className="num">{p.tools}</span> TOOLS
          </div>
        );
      if (p.note) return <div className="mono py-1 text-[11px] text-fg-3">{p.note}</div>;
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
    <section aria-labelledby="diff-heading" className="mt-10 min-w-0">
      <div className="mb-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-rule pb-2">
        <Label as="h2" id="diff-heading" className="flex items-center gap-2 text-fg-2">
          <FileDiff size={14} strokeWidth={1.5} aria-hidden /> Changes
        </Label>
        <span className="mono text-[11px] text-fg-3">
          {files.length} FILES · <span className="text-fg">+{total.add}</span> <span className="text-fg-2">-{total.del}</span>
        </span>
      </div>
      <ul className="min-w-0">
        {files.map((f) => {
          const isOpen = open.has(f.filePath);
          return (
            <li key={f.filePath} className="min-w-0 border-b border-rule">
              <button
                type="button"
                onClick={() => toggle(f.filePath)}
                aria-expanded={isOpen}
                className="flex min-h-10 w-full min-w-0 items-center gap-2 px-3 py-2 text-left transition-state hover:bg-bg-1"
              >
                <ChevronRight size={14} strokeWidth={1.5} aria-hidden className={cn("shrink-0 text-fg-3", isOpen && "rotate-90")} />
                <span className="mono min-w-0 truncate text-[11px] text-fg">{f.filePath}</span>
                <span className="mono ml-auto shrink-0 text-[11px]">
                  <span className="text-fg">+{f.additions}</span> <span className="text-fg-2">-{f.deletions}</span>
                </span>
              </button>
              {isOpen && f.patch && (
                <pre
                  tabIndex={0}
                  aria-label={`Patch for ${f.filePath}`}
                  className="mono overflow-x-auto border-t border-rule bg-bg py-2 text-[11px] leading-relaxed"
                >
                  {f.patch.split("\n").map((line, i) => (
                    <div
                      key={i}
                      className={cn(
                        "border-l-2 px-3",
                        line.startsWith("+") && !line.startsWith("+++")
                          ? "border-fg bg-bg-1 text-fg"
                          : line.startsWith("-") && !line.startsWith("---")
                            ? "border-rule-strong text-fg-3"
                            : line.startsWith("@@")
                              ? "mt-1 border-transparent text-fg-2"
                              : "border-transparent text-fg-2",
                      )}
                    >
                      {line || " "}
                    </div>
                  ))}
                </pre>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
