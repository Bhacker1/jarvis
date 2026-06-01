import type { WSContext } from "hono/ws";
import type { JobEvent } from "@jarvis/shared";
import { warn } from "../util/log";

/** A live client connection and what it is subscribed to. */
export interface Conn {
  ws: WSContext;
  jobs: Set<string>;
  global: boolean;
}

/**
 * Connection registry + fan-out. Deliberately "dumb": it never imports the
 * orchestrator, so the orchestrator can import it without a cycle. The WS route
 * owns message handling (subscribe/replay/input) and calls into here.
 */
class Hub {
  private conns = new Set<Conn>();

  add(ws: WSContext): Conn {
    const c: Conn = { ws, jobs: new Set(), global: false };
    this.conns.add(c);
    return c;
  }

  remove(c: Conn) {
    this.conns.delete(c);
  }

  subscribe(c: Conn, jobId: string) {
    c.jobs.add(jobId);
  }

  unsubscribe(c: Conn, jobId: string) {
    c.jobs.delete(jobId);
  }

  setGlobal(c: Conn, on = true) {
    c.global = on;
  }

  private safeSend(c: Conn, data: string) {
    try {
      c.ws.send(data);
    } catch (e) {
      warn("ws send failed", (e as Error).message);
      this.conns.delete(c);
    }
  }

  /** Push a job event to every client subscribed to that job. */
  jobEvent(ev: JobEvent) {
    const msg = JSON.stringify({ type: "job_event", event: ev });
    for (const c of this.conns) if (c.jobs.has(ev.jobId)) this.safeSend(c, msg);
  }

  /** Push a global event (job_created, status changes, memory warnings…). */
  global(kind: string, data: unknown) {
    const msg = JSON.stringify({
      type: "global",
      event: { kind, data, at: Date.now() },
    });
    for (const c of this.conns) if (c.global) this.safeSend(c, msg);
  }

  send(c: Conn, payload: unknown) {
    this.safeSend(c, JSON.stringify(payload));
  }

  get size() {
    return this.conns.size;
  }
}

export const hub = new Hub();
