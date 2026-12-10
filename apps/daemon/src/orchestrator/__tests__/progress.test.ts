import { describe, expect, test } from "bun:test";
import type { JobEvent } from "@jarvis/shared";
import {
  EDITING_BAND,
  ETA_MAX_SEC,
  ETA_MIN_SEC,
  FALLBACK_PRIOR_SEC,
  MAX_BACKSLIDE_PCT,
  MAX_RUNNING_FRACTION,
  PHASE_TAU,
  PHASE_WEIGHT,
  PLANNING_BAND,
  TODO_WEIGHT,
  VERIFY_CEILING,
  VERIFY_SETTLE_MS,
  classifyToolUse,
  describeProgress,
  estimateQueue,
  estimateRunning,
  guardPercent,
  priorFromDurations,
  priorRemaining,
  progressPhrase,
  signalsFromEvents,
  smoothEta,
  stripHeredocBodies,
  toPercent,
  todoTally,
} from "../progress";

const T0 = 1_700_000_000_000;
const PRIOR = 1200;
const SETTLE_SEC = VERIFY_SETTLE_MS / 1000;
let seq = 0;
const ev = (type: JobEvent["type"], payload: unknown, at: number): JobEvent => ({ seq: ++seq, jobId: "j", type, payload, at });
const start = (at = T0) => ev("notification", { kind: "turn_start", text: "go", resume: false }, at);
const tool = (name: string, input: unknown, at: number, parentToolUseId: string | null = null) => ev("tool_use", { id: `t${seq}`, name, input, parentToolUseId }, at);
const bash = (command: string, at: number) => tool("Bash", { command }, at);
const edit = (at: number) => tool("Edit", { file_path: "/repo/a.ts" }, at);
const todos = (...statuses: string[]) => ({ todos: statuses.map((status, i) => ({ content: `step ${i}`, status })) });
const sec = (s: number) => T0 + s * 1000;

/** The documented fallback formula (no verifying), for asserting without magic numbers. */
const pTime = (e: number) => (e <= 0 ? 0 : e / (e + priorRemaining(e, PRIOR)));
const planning = (e: number) => PLANNING_BAND[0] + (PLANNING_BAND[1] - PLANNING_BAND[0]) * (1 - Math.exp(-e / (PHASE_TAU.planning * PRIOR)));
const editing = (t: number) => EDITING_BAND[0] + (EDITING_BAND[1] - EDITING_BAND[0]) * (1 - Math.exp(-t / (PHASE_TAU.editing * PRIOR)));
const blend = (band: number, e: number) => PHASE_WEIGHT * band + (1 - PHASE_WEIGHT) * pTime(e);

describe("todo-based progress", () => {
  test("TodoWrite tally drives the fraction; a later list replaces the earlier one", () => {
    const s = signalsFromEvents([start(), tool("TodoWrite", todos("completed", "completed", "in_progress", "pending", "pending"), sec(10))]);
    expect(todoTally(s)).toEqual({ total: 5, completed: 2, inProgress: 1 });
    const est = estimateRunning(s, sec(60), PRIOR);
    expect(est.basis).toBe("todos");
    expect(est.fraction).toBeCloseTo(TODO_WEIGHT * 0.5 + (1 - TODO_WEIGHT) * blend(planning(60), 60), 9);

    const s2 = signalsFromEvents([start(), tool("TodoWrite", todos("completed", "pending"), sec(10)), tool("TodoWrite", todos("completed", "completed", "completed", "pending"), sec(20))]);
    expect(todoTally(s2)).toEqual({ total: 4, completed: 3, inProgress: 0 });
    const s3 = signalsFromEvents([start(), tool("TodoWrite", todos("completed"), sec(10)), tool("TodoWrite", { todos: [] }, sec(20))]);
    expect(todoTally(s3)).toBeNull();
  });

  test("a sub-agent's TodoWrite is ignored", () => {
    const s = signalsFromEvents([start(), tool("TodoWrite", todos("completed", "completed"), sec(10), "toolu_parent")]);
    expect(todoTally(s)).toBeNull();
    expect(estimateRunning(s, sec(60), PRIOR).basis).toBe("phase");
  });

  test("task tally: fresh session counts creates, resumed session counts updated ids, deleted drops out", () => {
    const fresh = signalsFromEvents([
      start(),
      ...[1, 2, 3, 4, 5].map((i) => tool("TaskCreate", { subject: `t${i}` }, sec(i))),
      tool("TaskUpdate", { taskId: "1", status: "completed" }, sec(6)),
      tool("TaskUpdate", { taskId: "2", status: "completed" }, sec(7)),
      tool("TaskUpdate", { taskId: "3", status: "in_progress" }, sec(8)),
      tool("TaskUpdate", { status: "completed" }, sec(9)), // no id: ignored
      tool("TaskUpdate", { taskId: "4", status: "bogus" }, sec(10)), // odd status: ignored
      tool("TaskUpdate", null, sec(11)),
    ]);
    expect(todoTally(fresh)).toEqual({ total: 5, completed: 2, inProgress: 1 });

    const resumed = signalsFromEvents([start(), tool("TaskUpdate", { taskId: "6", status: "completed" }, sec(1)), tool("TaskUpdate", { taskId: 7, status: "in_progress" }, sec(2))]);
    expect(todoTally(resumed)).toEqual({ total: 2, completed: 1, inProgress: 1 });

    const withDelete = signalsFromEvents([
      start(),
      ...[1, 2, 3, 4].map((i) => tool("TaskCreate", { subject: `t${i}` }, sec(i))),
      tool("TaskUpdate", { taskId: "1", status: "completed" }, sec(5)),
      tool("TaskUpdate", { taskId: "3", status: "deleted" }, sec(6)),
    ]);
    expect(todoTally(withDelete)).toEqual({ total: 3, completed: 1, inProgress: 0 });
    expect(todoTally(signalsFromEvents([start(), tool("TaskUpdate", { taskId: "1", status: "deleted" }, sec(1))]))).toBeNull();
  });
});

describe("phase fallback", () => {
  test("planning before any edit, editing after the first Edit", () => {
    const s = signalsFromEvents([start(), tool("Read", { file_path: "/repo/a.ts" }, sec(5))]);
    const p = estimateRunning(s, sec(300), PRIOR);
    expect(p.phase).toBe("planning");
    expect(p.fraction).toBeCloseTo(blend(planning(300), 300), 9);
    const e = estimateRunning(signalsFromEvents([start(), edit(sec(60))]), sec(120), PRIOR);
    expect(e.phase).toBe("editing");
    expect(e.fraction).toBeCloseTo(blend(editing(60), 120), 9);
  });

  test("pTime anchoring: no detected edits at elapsed = prior is well past the planning band but below editing's end", () => {
    const s = signalsFromEvents([start(), bash("ls", sec(10))]);
    const { fraction, phase } = estimateRunning(s, sec(PRIOR), PRIOR);
    expect(phase).toBe("planning");
    expect(fraction).toBeGreaterThan(PLANNING_BAND[1] + 0.1);
    expect(fraction).toBeLessThan(EDITING_BAND[1]);
  });

  test("verify before any edit does not count", () => {
    const s = signalsFromEvents([start(), bash("bun test", sec(10)), bash("npx tsc --noEmit", sec(20))]);
    expect(s.verifyRunsSinceEdit).toBe(0);
    expect(s.verifySinceEditAt).toBeNull();
    expect(estimateRunning(s, sec(30 + SETTLE_SEC), PRIOR).phase).toBe("planning");
  });

  test("verifying: entered only after a verify run + settle, continuous at entry, rises, capped, ends on a new edit", () => {
    const editAt = 300;
    const evs = [start(), edit(sec(editAt)), bash("bun test", sec(editAt + 30))];
    const s = signalsFromEvents(evs);
    const v0 = editAt + SETTLE_SEC;
    expect(estimateRunning(s, sec(v0 - 1), PRIOR).phase).toBe("editing");
    const before = estimateRunning(s, sec(v0 - 0.5), PRIOR);
    const after = estimateRunning(s, sec(v0 + 0.5), PRIOR);
    expect(after.phase).toBe("verifying");
    expect(Math.abs(after.fraction - before.fraction)).toBeLessThan(0.01);
    const later = estimateRunning(s, sec(v0 + 600), PRIOR);
    expect(later.fraction).toBeGreaterThan(after.fraction);
    expect(estimateRunning(s, sec(v0 + 3 * PRIOR), PRIOR).fraction).toBeLessThan(VERIFY_CEILING);
    expect(estimateRunning(s, sec(v0 + 50 * PRIOR), PRIOR).fraction).toBeLessThanOrEqual(VERIFY_CEILING); // asymptote

    // a fix-up edit ends verifying (not latched)
    const s2 = signalsFromEvents([...evs, edit(sec(v0 + 60))]);
    expect(estimateRunning(s2, sec(v0 + 90), PRIOR).phase).toBe("editing");
  });

  test("no verify run → no verifying however long edits have settled; an edit inside the settle window keeps editing", () => {
    expect(estimateRunning(signalsFromEvents([start(), edit(sec(60))]), sec(60 + 10 * SETTLE_SEC), PRIOR).phase).toBe("editing");
    const s = signalsFromEvents([start(), edit(sec(100)), bash("bun test", sec(130)), edit(sec(160))]);
    expect(estimateRunning(s, sec(100 + SETTLE_SEC + 10), PRIOR).phase).toBe("editing");
  });

  test("turn_start resets the signals", () => {
    const s = signalsFromEvents([start(), edit(sec(10)), tool("TodoWrite", todos("completed"), sec(11)), start(sec(5000))]);
    expect(s.edits).toBe(0);
    expect(todoTally(s)).toBeNull();
    expect(s.turnStartAt).toBe(sec(5000));
  });

  test("events with seq <= lastSeq are ignored", () => {
    const st = start();
    const e = edit(sec(10));
    expect(signalsFromEvents([st, e, e]).edits).toBe(1);
  });
});

describe("classification", () => {
  const k = (command: string) => classifyToolUse("Bash", { command });

  test("edits", () => {
    expect(k("sed -i '' 's/a/b/' src/x.ts")).toBe("edit");
    expect(k("cat > src/new.ts <<'EOF'\nexport {}\nEOF")).toBe("edit");
    expect(k("cat <<EOF > apps/daemon/x.ts\nhi\nEOF")).toBe("edit");
    expect(k("python3 - <<'EOF'\np='src/x.ts'\ns=open(p).read()\nopen(p,'w').write(s.replace('a','b'))\nEOF")).toBe("edit");
    expect(k(`node -e "require('fs').writeFileSync('x.json', '{}')"`)).toBe("edit");
    expect(k("sed -i 's/a/b/' x.ts && bun test")).toBe("edit+verify");
    expect(classifyToolUse("Write", { file_path: "/repo/a.ts" })).toBe("edit");
    expect(classifyToolUse("Write", { file_path: "/tmp/scratch.ts" })).toBe("other");
  });

  test("not edits", () => {
    expect(k("cat > /tmp/x <<'EOF'\nscratch\nEOF")).toBe("other");
    expect(k("cd /tmp/x && cat > f.ts <<EOF\nscratch\nEOF")).toBe("other");
    expect(k("git apply /tmp/p.diff")).toBe("other");
    expect(k("patch -p1 < /tmp/p.diff")).toBe("other");
    expect(k("sed -n '1,20p' src/x.ts")).toBe("other");
    expect(k("python3 -c 'print(1)'")).toBe("other");
    // a quoted SQL string that merely contains `cat >` and `<<` is not a heredoc edit
    expect(k(`DB="file:x.db?mode=ro"; sqlite3 "$DB" "\nselect sum(case when c like '%<<%' and (c like '%cat >%' or c like '%tee %') then 1 else 0 end) from t;"`)).toBe("other");
    expect(k("tee src/x.ts <<'EOF'\nhi\nEOF")).toBe("edit");
  });

  test("verify only at the start of a segment, never inside a heredoc body", () => {
    expect(k("cd apps/daemon && npx tsc --noEmit")).toBe("verify");
    expect(k("cd apps/daemon && bun test src/x 2>&1 | tail -5")).toBe("verify");
    expect(k("FOO=1 timeout 300 pnpm --filter daemon typecheck")).toBe("verify");
    expect(k("cd $W/apps/daemon && ../../node_modules/.bin/tsc --noEmit -p tsconfig.json 2>&1 | head")).toBe("verify");
    expect(k("$W/node_modules/.bin/tsc --noEmit")).toBe("verify");
    expect(k("for p in a b; do (cd $p && bun test); done")).toBe("verify");
    expect(k(`grep -n "bun test" package.json`)).toBe("other");
    expect(k("sed -n 1,60p foo.test.ts")).toBe("other");
    expect(k("cat tsconfig.json")).toBe("other");
    expect(k("python3 - <<'EOF'\nimport subprocess\nprint('run tsc next')\nEOF")).toBe("other");
    expect(stripHeredocBodies("a <<'EOF'\nbody tsc\nEOF\nb")).toBe("a <<'EOF'\nb");
  });
});

describe("ETA", () => {
  test("early in a run the estimate stays close to the prior", () => {
    const { etaSec } = estimateRunning(signalsFromEvents([start()]), sec(30), PRIOR);
    expect(Math.abs(etaSec - PRIOR)).toBeLessThan(0.2 * PRIOR);
  });

  test("smoothEta moves part way after a short dt and counts down when raw is unchanged", () => {
    const prev = { sec: 600, at: T0 };
    const up = smoothEta(prev, 3000, T0 + 5000);
    expect(up).toBeGreaterThan(600);
    expect(up).toBeLessThan(3000 / 2);
    expect(smoothEta(prev, 600, T0 + 10_000)).toBeLessThan(600);
    expect(smoothEta(null, 1234, T0)).toBe(1234);
    expect(smoothEta({ sec: 40, at: T0 }, 0, T0 + 600_000)).toBe(ETA_MIN_SEC);
    expect(smoothEta({ sec: ETA_MAX_SEC, at: T0 }, 10 * ETA_MAX_SEC, T0 + 600_000)).toBe(ETA_MAX_SEC);
  });

  test("raw ETA is clamped", () => {
    expect(estimateRunning(signalsFromEvents([start()]), sec(1), 100_000).etaSec).toBe(ETA_MAX_SEC);
    const done = signalsFromEvents([start(), tool("TodoWrite", todos("completed", "completed"), sec(1)), edit(sec(2)), bash("bun test", sec(3))]);
    expect(estimateRunning(done, sec(3 + SETTLE_SEC + 1), 10).etaSec).toBeGreaterThanOrEqual(ETA_MIN_SEC);
  });
});

describe("never 100% while running", () => {
  test("all todos completed + hours in verifying", () => {
    const s = signalsFromEvents([start(), tool("TodoWrite", todos("completed", "completed", "completed"), sec(1)), edit(sec(2)), bash("bun test", sec(3))]);
    const est = estimateRunning(s, sec(5 * 3600), PRIOR);
    expect(est.phase).toBe("verifying");
    expect(est.fraction).toBeLessThanOrEqual(MAX_RUNNING_FRACTION);
    expect(toPercent(est.fraction)).toBeLessThanOrEqual(97);
    expect(toPercent(1)).toBe(97);
  });

  test("guardPercent allows at most a MAX_BACKSLIDE_PCT drop", () => {
    expect(guardPercent(50, 40)).toBe(50 - MAX_BACKSLIDE_PCT);
    expect(guardPercent(50, 49)).toBe(49);
    expect(guardPercent(50, 60)).toBe(60);
  });
});

describe("queue", () => {
  test("slots from running ETAs, then prior-length runs", () => {
    const q = estimateQueue([300, 900], 3, 2, 1200);
    expect(q.map((x) => x.startsInSec)).toEqual([300, 900, 1500]);
    expect(q.map((x) => x.etaSec)).toEqual([1500, 2100, 2700]);
    expect(q.map((x) => x.position)).toEqual([1, 2, 3]);
  });

  test("a free slot starts now; more running than concurrency uses the largest finish times", () => {
    expect(estimateQueue([300], 1, 2, 1200)[0]!.startsInSec).toBe(0);
    expect(estimateQueue([100, 500, 900], 2, 2, 1200).map((x) => x.startsInSec)).toEqual([500, 900]);
    expect(estimateQueue([100], 2, 0, 1200).map((x) => x.startsInSec)).toEqual([100, 1300]);
  });
});

describe("prior + wording", () => {
  test("priorFromDurations median + fallback", () => {
    expect(priorFromDurations([300, 100, 200])).toBe(200);
    expect(priorFromDurations([100, 200, 300, 400])).toBe(250);
    expect(priorFromDurations([])).toBe(FALLBACK_PRIOR_SEC);
    expect(priorFromDurations([], 42)).toBe(42);
  });

  test("progressPhrase / describeProgress", () => {
    expect(progressPhrase({ status: "running", progress: 42, etaSec: 360 })).toBe("42%, ~6 min left");
    expect(describeProgress({ status: "running", progress: 42, etaSec: 360 })).toBe("progress 42%, ~6 min left");
    expect(describeProgress({ status: "running", progress: 42, etaSec: null })).toBe("progress 42%");
    expect(describeProgress({ status: "running", progress: 96, etaSec: 60 })).toBe("progress 96%, finishing up");
    expect(describeProgress({ status: "queued", queuePosition: 2, startsInSec: 600 })).toBe("2nd in line, starts in ~10 min");
    expect(progressPhrase({ status: "queued", queuePosition: 2, startsInSec: 600 })).toBe("2nd in line, starts in ~10 min");
    expect(describeProgress({ status: "queued", queuePosition: 11, startsInSec: null })).toBe("11th in line");
    expect(describeProgress({ status: "queued", queuePosition: 21, startsInSec: null })).toBe("21st in line");
    expect(describeProgress({ status: "queued", queuePosition: 13, startsInSec: null })).toBe("13th in line");
    expect(describeProgress({ status: "succeeded", progress: 100 })).toBeNull();
    expect(describeProgress({ status: "running" })).toBeNull();
  });
});
