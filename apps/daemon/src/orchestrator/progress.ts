// Progress + ETA estimate for a running Claude Code job. Pure: no db/hub/config,
// every function takes `now` / the historical prior as parameters, so it is
// deterministic and testable. The stateful glue lives in ./progress-tracker.
//
// It is an ESTIMATE built from heuristics over the job's event stream:
//   1. the lead's own todo list (TodoWrite / TaskCreate+TaskUpdate), when it keeps one;
//   2. otherwise a fallback that is half a coarse phase band (planning → editing,
//      detected from tool calls) and half the historical pace, so phases we fail
//      to detect cannot pin the bar. "Verifying" is never latched: it holds only
//      while edits have settled after a test/typecheck run, starts from wherever
//      the fallback was (no jump) and creeps slowly toward VERIFY_CEILING.
import { formatEta, type JobEvent, type JobProgressInfo } from "@jarvis/shared";

export const FALLBACK_PRIOR_SEC = 1200; // 20 min when there is no history
export const MAX_RUNNING_FRACTION = 0.97; // never 100% until the job has actually finished
export const PLANNING_BAND = [0, 0.15] as const;
export const EDITING_BAND = [0.15, 0.75] as const;
export const VERIFY_CEILING = 0.95;
/** Time constant of each phase's creep, as a fraction of the prior. */
export const PHASE_TAU = { planning: 0.15, editing: 0.6, verifying: 0.3 } as const;
export const PHASE_WEIGHT = 0.5; // fallback = half phase band, half historical pace
export const LINDY = 0.4; // a run that has outlasted the prior is expected to need another 40% of its age
export const TODO_WEIGHT = 0.7;
export const VERIFY_SETTLE_MS = 180_000;
export const ETA_TAU_SEC = 30;
export const ETA_MIN_SEC = 30;
export const ETA_MAX_SEC = 6 * 3600;
export const MAX_BACKSLIDE_PCT = 2;

export type RunningPhase = "planning" | "editing" | "verifying";
export type TodoTally = { total: number; completed: number; inProgress: number };
type TaskStatus = "pending" | "in_progress" | "completed" | "deleted";

/** Everything the estimator knows about the CURRENT turn of one job. */
export interface TurnSignals {
  lastSeq: number;
  turnStartAt: number | null;
  edits: number;
  firstEditAt: number | null;
  lastEditAt: number | null;
  verifyRunsSinceEdit: number;
  /** `at` of the first verify run since the most recent edit; cleared by every edit. */
  verifySinceEditAt: number | null;
  /** Latest TodoWrite list (main thread only); null = none / cleared. */
  todoWrite: TodoTally | null;
  todoWriteSeq: number;
  /** TaskCreate calls this turn. Ids are not assumed (a resumed session continues numbering). */
  taskCreates: number;
  /** Status per task id, fed only by TaskUpdate. */
  taskStatus: Map<string, TaskStatus>;
  taskSeq: number;
}

export function newSignals(): TurnSignals {
  return {
    lastSeq: 0,
    turnStartAt: null,
    edits: 0,
    firstEditAt: null,
    lastEditAt: null,
    verifyRunsSinceEdit: 0,
    verifySinceEditAt: null,
    todoWrite: null,
    todoWriteSeq: -1,
    taskCreates: 0,
    taskStatus: new Map(),
    taskSeq: -1,
  };
}

// ── Tool classification ──────────────────────────────────────────────────────
// Heuristic. Plenty of jobs edit through Bash, so a few common shell idioms count
// as edits; anything we miss is covered by the fallback's historical pace.
// Shell patterns run on the command with heredoc BODIES stripped (a script that
// merely mentions `tsc` is not a typecheck) and, where it matters, only at the
// start of a command segment (`grep "bun test" x` is not a test run).

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SCRATCH_PATH = /^(?:\/tmp\/|\/private\/tmp\/|\/var\/folders\/|\/dev\/)/;
const CD_SCRATCH = /^cd\s+['"]?(?:\/tmp|\/private\/tmp|\/var\/folders)(?:[\/'"\s]|$)/;

// Edits at the start of a segment (optionally fed by xargs).
const SEGMENT_EDIT_RES = [
  /^(?:xargs\s+(?:-\S+\s+)*)?sed\s+(?:-[a-zA-Z]+\s+)*(?:-[a-zA-Z]*i\b|--in-place)/, // sed -i, sed -E -i, sed -i ''
  /^(?:xargs\s+(?:-\S+\s+)*)?perl\s+(?:-[a-zA-Z]+\s+)*-[a-zA-Z]*i/, // perl -pi -e, perl -p -i
];
// Heredoc redirected into a file, as its own segment: `cat > f <<'EOF'`, `cat <<EOF > f`, `tee [-a] f <<EOF`.
const HEREDOC_CAT = /^cat\s+(?:<<-?\s*['"]?\w+['"]?\s*)?>>?\s*(['"]?)([^\s'"<>|;&]+)\1/;
const HEREDOC_TEE = /^tee\s+(?:-a\s+)?(['"]?)([^\s'"<>|;&]+)\1/;
// A script (heredoc or -c/-e) that writes files; the write call is looked for in the ORIGINAL text.
const SCRIPT_RUNNER = /^(?:python3?|node|bun)\b/;
const SCRIPT_INLINE = /<<|\s-[ce]\b/;
const SCRIPT_WRITE = /\.write\(|write_text\(|writeFileSync\(|Bun\.write\(/;

const VERIFY_RES = [
  /^(?:npx\s+|bunx\s+|pnpm\s+exec\s+)?(?:\S*\/)?(?:tsc|pytest|vitest|jest|eslint)\b/, // also node_modules/.bin/tsc
  /^(?:pnpm|npm|yarn|bun)\b[^\n]*\s(?:test|typecheck|type-check|lint|build)\b/, // bun test, pnpm --filter x build
  /^next\s+build\b/,
  /^(?:cargo|go)\s+(?:test|build|vet|check|clippy)\b/,
];

/** Replace every heredoc block with just its opening line. */
export function stripHeredocBodies(cmd: string): string {
  const out: string[] = [];
  const pending: string[] = []; // terminators still to be seen, in order
  for (const line of cmd.split("\n")) {
    if (pending.length) {
      if (line.trim() === pending[0]) pending.shift();
      continue;
    }
    out.push(line);
    for (const m of line.matchAll(/(?<!<)<<(?!<)-?\s*(['"]?)(\w+)\1/g)) pending.push(m[2]!);
  }
  return out.join("\n");
}

/** Command segments split on && || ; | and newlines, with `(`, `VAR=x`, `time`, `timeout N`, `do`/`then`/`else` prefixes dropped. */
function segments(cmd: string): string[] {
  return cmd
    .split(/&&|\|\||;|\||\n/)
    .map((seg) =>
      seg
        .trim()
        .replace(/^[({]\s*/, "")
        .replace(/^(?:(?:do|then|else)\s+)/, "")
        .replace(/^(?:[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|\S*)\s+)*/, "")
        .replace(/^(?:time\s+|timeout\s+\S+\s+)*/, ""),
    )
    .filter(Boolean);
}

export type ToolKind = "edit" | "verify" | "edit+verify" | "other";

/** What a tool call means for progress. A Bash command can be both (`sed -i … && bun test`). */
export function classifyToolUse(name: unknown, input: unknown): ToolKind {
  const inp = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  if (typeof name === "string" && EDIT_TOOLS.has(name)) {
    const target = inp.file_path ?? inp.notebook_path;
    return typeof target === "string" && SCRATCH_PATH.test(target) ? "other" : "edit";
  }
  if (name !== "Bash" || typeof inp.command !== "string") return "other";
  const original = inp.command;
  const stripped = stripHeredocBodies(original);
  const segs = segments(stripped);
  const verify = segs.some((s) => VERIFY_RES.some((re) => re.test(s)));
  let edit = false;
  if (!(segs[0] && CD_SCRATCH.test(segs[0]))) {
    edit =
      segs.some((s) => SEGMENT_EDIT_RES.some((re) => re.test(s))) ||
      segs.some((seg) => {
        if (!seg.includes("<<")) return false;
        const m = HEREDOC_CAT.exec(seg) ?? HEREDOC_TEE.exec(seg);
        return !!m && !!m[2] && !SCRATCH_PATH.test(m[2]);
      }) ||
      (SCRIPT_WRITE.test(original) && segs.some((s) => SCRIPT_RUNNER.test(s) && SCRIPT_INLINE.test(s)));
  }
  return edit && verify ? "edit+verify" : edit ? "edit" : verify ? "verify" : "other";
}

// ── Todo lists ───────────────────────────────────────────────────────────────

function tallyTodoWrite(todos: unknown[]): TodoTally | null {
  const t: TodoTally = { total: 0, completed: 0, inProgress: 0 };
  for (const item of todos) {
    if (!item || typeof item !== "object") continue;
    t.total++;
    const st = (item as Record<string, unknown>).status;
    if (st === "completed") t.completed++;
    else if (st === "in_progress") t.inProgress++;
  }
  return t.total > 0 ? t : null;
}

function ingestTodoTool(s: TurnSignals, name: string, inp: Record<string, unknown>, seq: number) {
  if (name === "TodoWrite") {
    if (!Array.isArray(inp.todos)) return;
    s.todoWrite = tallyTodoWrite(inp.todos); // the latest list replaces the previous one; [] clears it
    s.todoWriteSeq = seq;
  } else if (name === "TaskCreate") {
    s.taskCreates++;
    s.taskSeq = seq;
  } else if (name === "TaskUpdate") {
    const st = inp.status;
    if (inp.taskId == null || (st !== "pending" && st !== "in_progress" && st !== "completed" && st !== "deleted")) return;
    s.taskStatus.set(String(inp.taskId), st);
    s.taskSeq = seq;
  }
}

/** Task-tool tally: total = max(creates − deleted, ids seen and not deleted). null when total ≤ 0. */
function taskTally(s: TurnSignals): TodoTally | null {
  let deleted = 0;
  let seen = 0;
  let completed = 0;
  let inProgress = 0;
  for (const st of s.taskStatus.values()) {
    if (st === "deleted") {
      deleted++;
      continue;
    }
    seen++;
    if (st === "completed") completed++;
    else if (st === "in_progress") inProgress++;
  }
  const total = Math.max(s.taskCreates - deleted, seen);
  return total > 0 ? { total, completed, inProgress } : null;
}

/** The todo tally to use: whichever list (TodoWrite vs TaskCreate/Update) was updated last. null = none. */
export function todoTally(s: TurnSignals): TodoTally | null {
  const tasks = taskTally(s);
  if (s.todoWrite && tasks) return s.todoWriteSeq >= s.taskSeq ? s.todoWrite : tasks;
  return s.todoWrite ?? tasks;
}

// ── Ingest ───────────────────────────────────────────────────────────────────

/**
 * Fold one event into the accumulator. MUTATES `s` in place and returns it
 * (a `turn_start` resets it in place too). O(1) per event. Events with
 * `seq <= lastSeq` are ignored so a replay plus the live feed cannot double count.
 */
export function ingest(s: TurnSignals, ev: JobEvent): TurnSignals {
  if (typeof ev.seq === "number") {
    if (ev.seq <= s.lastSeq) return s;
    s.lastSeq = ev.seq;
  }
  const p = (ev.payload && typeof ev.payload === "object" ? ev.payload : {}) as Record<string, unknown>;

  if (ev.type === "notification" && p.kind === "turn_start") {
    const lastSeq = s.lastSeq;
    Object.assign(s, newSignals(), { lastSeq, turnStartAt: ev.at });
    return s;
  }
  if (s.turnStartAt == null) s.turnStartAt = ev.at;

  if (ev.type === "tool_use") {
    const name = typeof p.name === "string" ? p.name : "";
    const inp = (p.input && typeof p.input === "object" ? p.input : {}) as Record<string, unknown>;
    // Sub-agents keep their own todo lists; only the lead's counts.
    if (p.parentToolUseId == null) ingestTodoTool(s, name, inp, typeof ev.seq === "number" ? ev.seq : s.lastSeq);
    const kind = classifyToolUse(name, inp);
    if (kind === "edit" || kind === "edit+verify") {
      s.edits++;
      s.firstEditAt ??= ev.at;
      s.lastEditAt = ev.at;
      s.verifyRunsSinceEdit = 0;
      s.verifySinceEditAt = null;
    }
    // A test/typecheck run before any edit is a baseline (planning), not verification.
    if ((kind === "verify" || kind === "edit+verify") && s.edits > 0) {
      if (s.verifyRunsSinceEdit === 0) s.verifySinceEditAt = ev.at;
      s.verifyRunsSinceEdit++;
    }
  }
  return s;
}

export function signalsFromEvents(events: JobEvent[]): TurnSignals {
  const s = newSignals();
  for (const ev of events) ingest(s, ev);
  return s;
}

// ── Estimate ─────────────────────────────────────────────────────────────────

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const creep = (sec: number, tauFrac: number, prior: number) => 1 - Math.exp(-Math.max(0, sec) / (tauFrac * prior));

/** Expected seconds left for a run of this age, from history alone. */
export function priorRemaining(elapsedSec: number, priorSec: number): number {
  return Math.max(priorSec - elapsedSec, LINDY * elapsedSec, 60);
}

/** Historical pace: elapsed / (elapsed + expected remaining). */
function pTime(s: TurnSignals, at: number, prior: number): number {
  const e = (at - (s.turnStartAt ?? at)) / 1000;
  return e <= 0 ? 0 : e / (e + priorRemaining(e, prior));
}

function pBand(s: TurnSignals, at: number, prior: number): number {
  if (s.edits === 0 || s.firstEditAt == null || at < s.firstEditAt) {
    const [lo, hi] = PLANNING_BAND;
    return lo + (hi - lo) * creep((at - (s.turnStartAt ?? at)) / 1000, PHASE_TAU.planning, prior);
  }
  const [lo, hi] = EDITING_BAND;
  return lo + (hi - lo) * creep((at - s.firstEditAt) / 1000, PHASE_TAU.editing, prior);
}

function blend(s: TurnSignals, at: number, prior: number): number {
  return PHASE_WEIGHT * pBand(s, at, prior) + (1 - PHASE_WEIGHT) * pTime(s, at, prior);
}

/** Start of the current verifying stretch, or null when not verifying right now. */
export function verifyingStart(s: TurnSignals, now: number): number | null {
  if (s.verifySinceEditAt == null || s.lastEditAt == null || now - s.lastEditAt < VERIFY_SETTLE_MS) return null;
  return Math.max(s.lastEditAt + VERIFY_SETTLE_MS, s.verifySinceEditAt);
}

export interface RunningEstimate {
  fraction: number;
  phase: RunningPhase;
  basis: "todos" | "phase";
  /** Raw (unsmoothed) seconds left. */
  etaSec: number;
}

export function estimateRunning(s: TurnSignals, now: number, priorSec: number): RunningEstimate {
  const elapsed = Math.max(0, now - (s.turnStartAt ?? now)) / 1000;
  const v0 = verifyingStart(s, now);
  let pFallback: number;
  if (v0 != null) {
    // Continuous at entry: start from the fallback at v0, then creep toward the ceiling.
    const base = blend(s, v0, priorSec);
    pFallback = base + (VERIFY_CEILING - base) * creep((now - v0) / 1000, PHASE_TAU.verifying, priorSec);
  } else {
    pFallback = blend(s, now, priorSec);
  }
  const phase: RunningPhase = v0 != null ? "verifying" : s.edits > 0 ? "editing" : "planning";
  const tally = todoTally(s);
  const pTodo = tally ? (tally.completed + 0.5 * tally.inProgress) / tally.total : 0;
  const p = tally ? TODO_WEIGHT * pTodo + (1 - TODO_WEIGHT) * pFallback : pFallback;
  const fraction = clamp(p, 0, MAX_RUNNING_FRACTION);

  const histRemaining = priorRemaining(elapsed, priorSec);
  // ETA = elapsed / progress × (1 − progress)
  const projected = fraction > 0.01 ? (elapsed * (1 - fraction)) / fraction : histRemaining;
  const early = fraction < 0.1 || elapsed < 120;
  // Weight on the projection; early on, lean on history.
  const w = early ? 0.15 : Math.min(0.85, 0.15 + ((fraction - 0.1) / 0.5) * 0.7);
  const etaSec = clamp(w * projected + (1 - w) * histRemaining, ETA_MIN_SEC, ETA_MAX_SEC);
  return { fraction, phase, basis: tally ? "todos" : "phase", etaSec };
}

/**
 * Time-aware EMA, independent of how often it is read: the previous estimate
 * counts down with the clock and moves toward `rawSec` with time constant ETA_TAU_SEC.
 */
export function smoothEta(prev: { sec: number; at: number } | null, rawSec: number, now: number): number {
  if (!prev) return rawSec;
  const dt = Math.max(0, now - prev.at) / 1000;
  const carried = Math.max(0, prev.sec - dt);
  const a = 1 - Math.exp(-dt / ETA_TAU_SEC);
  return clamp(carried + a * (rawSec - carried), ETA_MIN_SEC, ETA_MAX_SEC);
}

export function toPercent(fraction: number): number {
  return Math.min(97, Math.round(fraction * 100));
}

/** What is shown never drops more than MAX_BACKSLIDE_PCT below the highest value shown so far. */
export function guardPercent(peak: number, pct: number): number {
  return Math.max(pct, peak - MAX_BACKSLIDE_PCT);
}

// ── Queue + history ──────────────────────────────────────────────────────────

/**
 * Where each queued job will start: slots are the running jobs' finish times,
 * padded with 0 (free slot = starts now) up to `concurrency`. With more running
 * than `concurrency` allows (setting lowered), only the largest finish times are slots.
 */
export function estimateQueue(runningEtaSec: number[], queuedCount: number, concurrency: number, priorSec: number): { position: number; startsInSec: number; etaSec: number }[] {
  const c = Math.max(1, Math.floor(concurrency) || 1);
  const slots = [...runningEtaSec].sort((a, b) => b - a).slice(0, c);
  while (slots.length < c) slots.push(0);
  const out: { position: number; startsInSec: number; etaSec: number }[] = [];
  for (let i = 0; i < queuedCount; i++) {
    let k = 0;
    for (let j = 1; j < slots.length; j++) if (slots[j]! < slots[k]!) k = j;
    const t = slots[k]!;
    out.push({ position: i + 1, startsInSec: t, etaSec: t + priorSec });
    slots[k] = t + priorSec;
  }
  return out;
}

/** Median of past run durations (seconds); `fallback` when there is no history. */
export function priorFromDurations(durationsSec: number[], fallback = FALLBACK_PRIOR_SEC): number {
  const xs = durationsSec.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!xs.length) return fallback;
  const mid = xs.length >> 1;
  return xs.length % 2 ? xs[mid]! : (xs[mid - 1]! + xs[mid]!) / 2;
}

// ── Wording ──────────────────────────────────────────────────────────────────

export function ordinal(n: number): string {
  const m100 = n % 100;
  if (m100 >= 11 && m100 <= 13) return `${n}th`;
  const suffix = ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${suffix}`;
}

/** Bare phrase: "42%, ~6 min left", "96%, finishing up", "2nd in line, starts in ~10 min". */
export function progressPhrase(job: { status: string } & Partial<JobProgressInfo>): string | null {
  if (job.status === "running" && typeof job.progress === "number") {
    if (job.progress >= 95) return `${job.progress}%, finishing up`;
    return job.etaSec != null ? `${job.progress}%, ${formatEta(job.etaSec)} left` : `${job.progress}%`;
  }
  if (job.status === "queued" && typeof job.queuePosition === "number") {
    const line = `${ordinal(job.queuePosition)} in line`;
    return job.startsInSec != null ? `${line}, starts in ${formatEta(job.startsInSec)}` : line;
  }
  return null;
}

/** Short phrase for tools / voice: "progress 42%, ~6 min left", "2nd in line, starts in ~10 min". */
export function describeProgress(job: { status: string } & Partial<JobProgressInfo>): string | null {
  const phrase = progressPhrase(job);
  return phrase != null && job.status === "running" ? `progress ${phrase}` : phrase;
}
