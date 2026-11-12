import { Tag, type TagTone } from "./Tag";

/** Canonical state vocabulary → tone. Only ACTING/WAITING (and in-flight work)
 *  get the signal colour; failures are signal-outlined fg text. */
const MAP: Record<string, { label: string; tone: TagTone; live?: boolean }> = {
  // agent
  idle: { label: "IDLE", tone: "muted" },
  listening: { label: "LISTENING", tone: "strong" },
  thinking: { label: "THINKING", tone: "strong" },
  acting: { label: "ACTING", tone: "signal", live: true },
  waiting: { label: "WAITING FOR APPROVAL", tone: "signal" },
  // jobs
  queued: { label: "QUEUED", tone: "muted" },
  running: { label: "RUNNING", tone: "signal", live: true },
  needs_input: { label: "NEEDS INPUT", tone: "signal" },
  succeeded: { label: "OK", tone: "default" },
  failed: { label: "FAILED", tone: "fail" },
  cancelled: { label: "CANCELLED", tone: "muted" },
  // approvals
  pending: { label: "WAITING", tone: "signal" },
  approved: { label: "APPROVED", tone: "default" },
  denied: { label: "DENIED", tone: "fail" },
  expired: { label: "EXPIRED", tone: "muted" },
  // connectors
  ready: { label: "READY", tone: "default" },
  needs_setup: { label: "NEEDS SETUP", tone: "strong" },
  unavailable: { label: "UNAVAILABLE", tone: "muted" },
  error: { label: "FAILED", tone: "fail" },
};

export function stateLabelInfo(state: string): { label: string; tone: TagTone; live?: boolean } {
  return MAP[state] ?? { label: state.replace(/_/g, " ").toUpperCase(), tone: "default" };
}

/** `[ACTING]`-style label for a known state string; `suffix` appends e.g. a tool name. */
export function StateLabel({
  state,
  detail,
  suffix,
  className,
}: {
  state: string;
  /** Tooltip text. */
  detail?: string;
  suffix?: string;
  className?: string;
}) {
  const m = stateLabelInfo(state);
  return (
    <Tag tone={m.tone} live={m.live} title={detail} className={className}>
      {m.label}
      {suffix ? `:${suffix}` : ""}
    </Tag>
  );
}
