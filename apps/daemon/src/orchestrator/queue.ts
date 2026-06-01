import { DEFAULT_CONCURRENCY, MIN_FREE_BYTES } from "../config";
import * as repo from "../db/repo";
import { hub } from "../server/ws";
import { availableMemBytes } from "../util/mem";
import { now } from "../util/ids";
import { runJobTurn } from "./engine";

/**
 * Bounded worker pool. Caps concurrent Claude Code subprocesses and refuses to
 * start new ones when free memory is low — both critical on a 16GB Mac.
 */
class JobQueue {
  private running = new Map<string, AbortController>();

  private get concurrency(): number {
    return Number(repo.getSetting("concurrency", DEFAULT_CONCURRENCY)) || DEFAULT_CONCURRENCY;
  }

  get runningCount() {
    return this.running.size;
  }
  get queuedCount() {
    return repo.countJobs("queued");
  }
  isRunning(id: string) {
    return this.running.has(id);
  }
  abort(id: string) {
    this.running.get(id)?.abort();
  }
  /** Abort every running job (used on daemon shutdown). */
  abortAll() {
    for (const ac of this.running.values()) ac.abort();
  }
  enqueue() {
    this.tick();
  }

  private memOk() {
    return availableMemBytes() > MIN_FREE_BYTES;
  }

  tick() {
    while (this.running.size < this.concurrency) {
      if (!this.memOk()) {
        hub.global("memory_warning", {
          freeMemBytes: availableMemBytes(),
          minFreeBytes: MIN_FREE_BYTES,
        });
        break;
      }
      const next = repo.listQueuedJobs(1)[0];
      if (!next) break;
      this.start(next.id);
    }
  }

  private start(id: string) {
    const ac = new AbortController();
    this.running.set(id, ac);
    // runJobTurn flips the job to 'running' synchronously before its first
    // await, so the next listQueuedJobs() won't re-pick it.
    runJobTurn(id, ac.signal)
      .catch(() => {
        // If it crashed before flipping off 'queued', fail it so the queue
        // doesn't re-pick the same job forever.
        const j = repo.getJob(id);
        if (j && j.status === "queued") {
          repo.updateJob(id, { status: "failed", error: "job crashed before start", finishedAt: now() });
        }
      })
      .finally(() => {
        this.running.delete(id);
        this.tick();
      });
  }
}

export const queue = new JobQueue();
