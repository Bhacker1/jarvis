import { Tag, type TagTone } from "./Tag";

/** Canonical state vocabulary → wording + tone. Accent marks work in progress and
 *  anything waiting on the owner; green is done or ready; red is a failure. */
const MAP: Record<string, { label: string; tone: TagTone; live?: boolean }> = {
  // agent
  idle: { label: "Idle", tone: "muted" },
  listening: { label: "Listening", tone: "strong" },
  thinking: { label: "Thinking", tone: "strong" },
  acting: { label: "Working", tone: "signal", live: true },
  waiting: { label: "Needs approval", tone: "signal" },
  // jobs
  queued: { label: "Queued", tone: "muted" },
  running: { label: "Running", tone: "signal", live: true },
  needs_input: { label: "Needs input", tone: "signal" },
  succeeded: { label: "Done", tone: "ok" },
  failed: { label: "Failed", tone: "fail" },
  cancelled: { label: "Cancelled", tone: "muted" },
  // approvals
  pending: { label: "Waiting", tone: "signal" },
  approved: { label: "Approved", tone: "ok" },
  denied: { label: "Denied", tone: "fail" },
  expired: { label: "Expired", tone: "muted" },
  // connectors
  ready: { label: "Ready", tone: "ok" },
  needs_setup: { label: "Needs setup", tone: "strong" },
  unavailable: { label: "Unavailable", tone: "muted" },
  error: { label: "Failed", tone: "fail" },
};

export function stateLabelInfo(state: string): { label: string; tone: TagTone; live?: boolean } {
  return MAP[state] ?? { label: state.replace(/_/g, " "), tone: "default" };
}

/** Status chip for a known state string; `suffix` appends e.g. a tool name. */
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
      {suffix ? ` · ${suffix}` : ""}
    </Tag>
  );
}
