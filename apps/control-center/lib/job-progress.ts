// View logic for a Claude Code job's progress bar and time-remaining line.
// Pure (no React) so it is unit-tested in lib/__tests__/job-progress.test.ts.
// The daemon's numbers are estimates; every field may be absent (older daemon),
// in which case the view is null and the UI renders exactly as before.
import { formatEta, type Job, type JobProgressUpdate } from "@jarvis/shared";

export interface JobProgressView {
  tone: "running" | "queued" | "done";
  /** 0–100, bar fill. */
  pct: number;
  /** Shimmer only while the job is actually running. */
  live: boolean;
  /** The line of text; null = nothing to say. */
  label: string | null;
}

type ProgressJob = Pick<Job, "status" | "progress" | "etaSec" | "queuePosition" | "startsInSec" | "ranSec" | "startedAt" | "finishedAt">;

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** 1st 2nd 3rd 4th … 11th 12th 13th … 21st 22nd. */
export function ordinal(n: number): string {
  const r100 = n % 100;
  if (r100 >= 11 && r100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/** How long a finished run took: "40 s", "14 min", "1 h 5 min", "2 h". */
export function formatRan(sec: number): string {
  if (sec < 60) return `${Math.max(1, Math.round(sec))} s`;
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  const total = Math.round(sec / 60);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

export function jobProgressView(job: ProgressJob): JobProgressView | null {
  switch (job.status) {
    case "running": {
      if (!isNum(job.progress)) return null;
      // Never show a running job as complete, whatever the estimator says.
      const pct = Math.min(97, Math.max(0, Math.round(job.progress)));
      const label = pct >= 95 ? "Finishing up…" : isNum(job.etaSec) ? `${formatEta(job.etaSec)} left · ${pct}%` : `${pct}%`;
      return { tone: "running", pct, live: true, label };
    }
    case "queued": {
      const pos = isNum(job.queuePosition) ? job.queuePosition : null;
      const starts = isNum(job.startsInSec) ? job.startsInSec : null;
      if (pos === null && starts === null) return null;
      const parts = ["Queued"];
      if (pos !== null) parts.push(`${ordinal(pos)} in line`);
      if (starts !== null) parts.push(starts < 45 ? "starting soon" : `starts in ${formatEta(starts)}`);
      return { tone: "queued", pct: 0, live: false, label: parts.join(" · ") };
    }
    case "succeeded": {
      const sec = isNum(job.ranSec)
        ? job.ranSec
        : isNum(job.startedAt) && isNum(job.finishedAt)
          ? (job.finishedAt - job.startedAt) / 1000
          : null;
      if (sec === null) return null;
      return { tone: "done", pct: 100, live: false, label: `Done in ${formatRan(sec)}` };
    }
    default:
      return null;
  }
}

const FIELDS = ["progress", "etaSec", "progressPhase", "queuePosition", "startsInSec", "ranSec"] as const;

/** Patch a job with its entry from a `job_progress` event. Returns the SAME object
 *  when there is no entry or nothing changed, so React can skip the re-render. */
export function applyProgress<T extends Job>(job: T, items: JobProgressUpdate[] | undefined): T {
  if (!Array.isArray(items)) return job;
  const u = items.find((i) => i?.jobId === job.id);
  if (!u || FIELDS.every((k) => job[k] === u[k])) return job;
  return {
    ...job,
    progress: u.progress,
    etaSec: u.etaSec,
    progressPhase: u.progressPhase,
    queuePosition: u.queuePosition,
    startsInSec: u.startsInSec,
    ranSec: u.ranSec,
  };
}
