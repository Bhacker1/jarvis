"use client";
// School (docs/SCHOOL.md): what is due and overdue in Google Classroom, official
// grades from PowerSchool, the two connections, and the Telegram reminder settings.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { BellRing, ExternalLink, GraduationCap, LogIn, RefreshCw, Send, TriangleAlert } from "lucide-react";
import {
  SCHOOL_GLOBAL_KIND,
  type SchoolAssignment,
  type SchoolClassroomMode,
  type SchoolGradeClass,
  type SchoolGrades,
  type SchoolOverview,
  type SchoolSourceStatus,
  type SchoolStatus,
} from "@jarvis/shared";
import { api, DAEMON_BASE } from "@/lib/api";
import { useGlobalEvents } from "@/lib/ws";
import {
  assignmentHints,
  countsSummary,
  formatDue,
  formatLeadHours,
  formatPercent,
  gradeText,
  isHHMM,
  lateBy,
  parseLeadHours,
  relativePast,
  safeHref,
  scoreLine,
  sourceStateInfo,
  syncLine,
} from "@/lib/school";
import { Card, Empty, PageTitle } from "@/components/ui";
import { ErrorBox, Notice } from "@/components/mk2";
import { Button, Field, Input, LoadingRows, Spinner, Tag, Toggle, cn } from "@/components/primitives";

type Flash = { tone: "ok" | "warn" | "fail"; text: string };

const TODO_GROUPS: Array<[key: keyof SchoolOverview["todo"], label: string]> = [
  ["today", "Due today"],
  ["tomorrow", "Tomorrow"],
  ["week", "This week"],
  ["later", "Later"],
  ["noDue", "No due date"],
];

const ICON = { size: 16, strokeWidth: 1.75, "aria-hidden": true } as const;

export default function SchoolPage() {
  const [overview, setOverview] = useState<SchoolOverview | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  /** Which action is running (one at a time). */
  const [busy, setBusy] = useState<string | null>(null);
  const [flash, setFlash] = useState<Flash | null>(null);
  const seq = useRef(0);

  const load = useCallback(() => {
    const mine = ++seq.current;
    return api
      .schoolOverview()
      .then((o) => {
        if (mine !== seq.current) return;
        setOverview(o);
        setLoadErr(null);
        setNow(Date.now());
      })
      .catch((e) => {
        if (mine === seq.current) setLoadErr((e as Error).message || "Could not load School");
      });
  }, []);

  useEffect(() => {
    load();
    // Relative times ("synced 5 min ago") tick every minute; the lists regroup every five.
    const clock = setInterval(() => setNow(Date.now()), 60_000);
    const refresh = setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, 5 * 60_000);
    return () => {
      seq.current++;
      clearInterval(clock);
      clearInterval(refresh);
    };
  }, [load]);

  // Every sync, sign-in and settings change on the daemon fires this.
  useGlobalEvents([SCHOOL_GLOBAL_KIND], () => {
    load();
  });

  const applyStatus = useCallback((status: SchoolStatus) => {
    setOverview((o) => (o ? { ...o, status } : o));
  }, []);

  async function run<T>(key: string, fn: () => Promise<T>, onDone: (r: T) => void) {
    if (busy) return;
    setBusy(key);
    setFlash(null);
    try {
      onDone(await fn());
    } catch (e) {
      setFlash({ tone: "fail", text: (e as Error).message || "Request failed" });
    } finally {
      setBusy(null);
      load();
    }
  }

  const syncNow = () =>
    run(
      "sync",
      () => api.schoolSync("all"),
      (r) => {
        applyStatus(r.status);
        setFlash({ tone: r.ok ? "ok" : "warn", text: `Google Classroom: ${r.classroom} · PowerSchool: ${r.powerschool}` });
      },
    );

  const connectClassroom = () =>
    run("classroom", api.schoolClassroomConnect, (r) => {
      // Only ever follow a same-origin path (the daemon's own /oauth/google/start).
      if (r.url && r.url.startsWith("/") && !r.url.startsWith("//")) window.location.href = DAEMON_BASE + r.url;
      else setFlash({ tone: "warn", text: r.message || "Google sign-in cannot start yet." });
    });

  const disconnectClassroom = () => {
    if (!confirm("Disconnect Google Classroom? JARVIS forgets the school account and its synced assignments. Nothing changes in Classroom.")) return;
    run("classroom", api.schoolClassroomDisconnect, applyStatus);
  };

  const signinClassroomBrowser = () =>
    run("classroom", api.schoolClassroomBrowserSignin, (r) => {
      applyStatus(r.status);
      setFlash({ tone: r.started ? "ok" : "warn", text: r.message });
    });

  const disconnectClassroomBrowser = () => {
    if (!confirm("Stop reading Google Classroom through the browser? JARVIS forgets the synced assignments. Nothing changes in Classroom; the Google sign-in stays in JARVIS's own Chrome profile.")) return;
    run("classroom", api.schoolClassroomBrowserDisconnect, applyStatus);
  };

  const setClassroomMode = (mode: SchoolClassroomMode) =>
    run("classroom", () => api.schoolUpdateSettings({ classroom: { mode } }), applyStatus);

  const signinPowerschool = () =>
    run("powerschool", api.schoolPowerschoolSignin, (r) => {
      applyStatus(r.status);
      setFlash({ tone: r.started ? "ok" : "warn", text: r.message });
    });

  const disconnectPowerschool = () => {
    if (!confirm("Disconnect PowerSchool? JARVIS stops reading the portal and forgets the synced grades.")) return;
    run("powerschool", api.schoolPowerschoolDisconnect, applyStatus);
  };

  if (!overview) {
    return (
      <div className="mx-auto max-w-5xl min-w-0">
        <PageTitle title="School" subtitle="Google Classroom assignments and PowerSchool grades." />
        {loadErr ? <ErrorBox onRetry={() => void load()}>{loadErr}</ErrorBox> : <LoadingRows n={4} h="h-20" />}
      </div>
    );
  }

  const { status, todo, overdue, grades } = overview;
  const tz = status.timezone;
  const { classroom, powerschool } = status;
  const syncing = busy === "sync" || classroom.syncing || powerschool.syncing;
  const canSync = classroom.state !== "needs_setup" || powerschool.state !== "needs_setup";
  const todoTotal = TODO_GROUPS.reduce((n, [k]) => n + todo[k].length, 0);
  const classroomOn = classroom.state !== "needs_setup";
  const classroomBrowser = classroom.mode === "browser";
  const classroomWaiting = classroomBrowser && !!classroom.signinInProgress;

  return (
    <div className="mx-auto max-w-5xl min-w-0">
      <PageTitle
        title="School"
        subtitle={
          status.connected
            ? countsSummary(status.counts)
            : "Connect Google Classroom and PowerSchool to see what is due, what is overdue and your grades."
        }
        action={
          <Button
            variant="secondary"
            onClick={syncNow}
            disabled={syncing || !canSync || !!busy}
            title={canSync ? "Fetch Classroom and PowerSchool now" : "Connect a source first"}
            icon={syncing ? <Spinner label="Syncing" /> : <RefreshCw {...ICON} />}
          >
            {syncing ? "Syncing…" : "Sync now"}
          </Button>
        }
      />

      {loadErr && (
        <div className="mb-4">
          <ErrorBox onRetry={() => void load()}>Could not refresh, so this may be out of date: {loadErr}</ErrorBox>
        </div>
      )}
      {flash && (
        <div className="mb-4">
          <FlashBox flash={flash} />
        </div>
      )}

      {/* 1. Connections */}
      <section aria-label="Connections" className="grid min-w-0 gap-4 md:grid-cols-2">
        <SourceCard
          s={classroom}
          now={now}
          accountLabel={
            classroom.account?.includes("@")
              ? `Signed in as ${classroom.account}`
              : classroomBrowser && classroom.state === "ready"
                ? "Read through JARVIS's browser"
                : null
          }
          extra={
            <ModeChoice
              value={classroom.mode ?? "api"}
              disabled={!!busy || classroomWaiting || classroom.syncing}
              onChange={(m) => m !== classroom.mode && setClassroomMode(m)}
            />
          }
          hint={
            classroomBrowser
              ? classroomWaiting
                ? "A Chrome window is open on the Mac. Sign in there with your school Google account; this card updates when it is done."
                : classroom.state === "ready"
                  ? "Read-only: JARVIS reads your To-do lists about every 2 hours between 06:00 and 22:00."
                  : "Opens a Chrome window on the Mac at classroom.google.com. You sign in through your school's own page; JARVIS never asks for or stores your password and only reads your To-do lists."
              : classroom.state === "ready"
                ? null
                : "Connect from a browser on the Mac that runs JARVIS: Google hands the sign-in back to 127.0.0.1, which only that Mac can reach. If your school blocks third-party apps, use Browser sign-in instead."
          }
          hintLive={classroomWaiting}
          actions={
            classroomBrowser ? (
              <>
                {(classroom.state === "needs_setup" || classroom.state === "needs_signin") && (
                  <Button
                    variant="primary"
                    onClick={signinClassroomBrowser}
                    disabled={!!busy || classroomWaiting}
                    icon={classroomWaiting ? <Spinner label="Waiting for sign-in" /> : <LogIn {...ICON} />}
                  >
                    {classroom.state === "needs_signin" ? "Sign in again" : "Sign in with browser"}
                  </Button>
                )}
                {(classroom.state === "ready" || classroom.state === "error") && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={signinClassroomBrowser}
                    disabled={!!busy || classroomWaiting}
                    icon={classroomWaiting ? <Spinner label="Waiting for sign-in" /> : undefined}
                  >
                    Sign in again
                  </Button>
                )}
                {classroom.state !== "needs_setup" && classroom.state !== "unavailable" && (
                  <Button variant="ghost" size="sm" onClick={disconnectClassroomBrowser} disabled={!!busy || classroomWaiting}>
                    Disconnect
                  </Button>
                )}
              </>
            ) : (
              <>
                {classroom.state === "needs_setup" && (
                  <Button variant="primary" onClick={connectClassroom} disabled={!!busy} icon={<LogIn {...ICON} />}>
                    Connect Google Classroom
                  </Button>
                )}
                {(classroom.state === "needs_signin" || classroom.state === "error") && (
                  <Button variant={classroom.state === "needs_signin" ? "primary" : "secondary"} onClick={connectClassroom} disabled={!!busy} icon={<LogIn {...ICON} />}>
                    Reconnect
                  </Button>
                )}
                {classroom.state !== "needs_setup" && (
                  <Button variant="ghost" size={classroom.state === "ready" ? "sm" : "md"} onClick={disconnectClassroom} disabled={!!busy}>
                    Disconnect
                  </Button>
                )}
              </>
            )
          }
        />
        <SourceCard
          s={powerschool}
          now={now}
          accountLabel={powerschool.account ?? status.powerschoolSettings.url}
          hint={
            powerschool.signinInProgress
              ? "A Chrome window is open on the Mac. Sign in there with your school account; this card updates when it is done."
              : powerschool.state === "ready"
                ? null
                : "Opens a Chrome window on the Mac. You sign in on the school's own page; JARVIS never asks for or stores your password."
          }
          hintLive={!!powerschool.signinInProgress}
          actions={
            <>
              {(powerschool.state === "needs_setup" || powerschool.state === "needs_signin") && (
                <Button
                  variant="primary"
                  onClick={signinPowerschool}
                  disabled={!!busy || !!powerschool.signinInProgress}
                  icon={powerschool.signinInProgress ? <Spinner label="Waiting for sign-in" /> : <LogIn {...ICON} />}
                >
                  {powerschool.state === "needs_signin" ? "Sign in again" : "Sign in to PowerSchool"}
                </Button>
              )}
              {(powerschool.state === "ready" || powerschool.state === "error") && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={signinPowerschool}
                  disabled={!!busy || !!powerschool.signinInProgress}
                  icon={powerschool.signinInProgress ? <Spinner label="Waiting for sign-in" /> : undefined}
                >
                  Sign in again
                </Button>
              )}
              {powerschool.state !== "needs_setup" && (
                <Button variant="ghost" size="sm" onClick={disconnectPowerschool} disabled={!!busy || !!powerschool.signinInProgress}>
                  Disconnect
                </Button>
              )}
            </>
          }
        />
      </section>

      {!status.connected ? (
        <div className="mt-6">
          <Empty>Assignments, overdue work and grades show up here after the first sync.</Empty>
        </div>
      ) : (
        <>
          {/* 2. To do */}
          <section aria-labelledby="school-todo" className="min-w-0">
            <SectionHead id="school-todo" title="To do" count={todoTotal} />
            {todoTotal === 0 ? (
              <Empty>{classroomOn ? "Nothing to do right now." : "Connect Google Classroom to see your assignments here."}</Empty>
            ) : (
              <ListPanel>
                {TODO_GROUPS.map(([key, label]) =>
                  todo[key].length === 0 ? null : (
                    <div key={key} className="border-b border-rule last:border-b-0">
                      <h3 className="label flex items-center gap-2 px-4 pb-1 pt-3 text-fg-3">
                        <span className={key === "today" ? "text-signal" : undefined}>{label}</span>
                        <span className="num">{todo[key].length}</span>
                      </h3>
                      <ul className="px-4 pb-1">
                        {todo[key].map((a) => (
                          <AssignmentRow key={`${a.source}:${a.id}`} a={a} tz={tz} now={now} />
                        ))}
                      </ul>
                    </div>
                  ),
                )}
              </ListPanel>
            )}
          </section>

          {/* 3. Overdue / missing */}
          <section aria-labelledby="school-overdue" className="min-w-0">
            <SectionHead id="school-overdue" title="Overdue" count={overdue.total} tone={overdue.total > 0 ? "fail" : undefined} />
            {overdue.total === 0 ? (
              <p className="text-[13px] text-fg-3">{classroomOn ? "Nothing overdue." : "Connect Google Classroom to track overdue work."}</p>
            ) : (
              <ListPanel>
                {overdue.courses.map((g) => (
                  <div key={g.courseId} className="border-b border-rule last:border-b-0">
                    <h3 className="flex min-w-0 items-center gap-2 px-4 pb-1 pt-3">
                      <span className="min-w-0 truncate text-[13px] font-semibold text-fg">{g.courseName}</span>
                      <Tag tone="fail" className="shrink-0">
                        {`${g.items.length} overdue`}
                      </Tag>
                    </h3>
                    <ul className="px-4 pb-1">
                      {g.items.map((a) => (
                        <AssignmentRow key={`${a.source}:${a.id}`} a={a} tz={tz} now={now} overdue hideCourse />
                      ))}
                    </ul>
                  </div>
                ))}
              </ListPanel>
            )}
          </section>

          {/* 4. Grades */}
          <GradesSection grades={grades} tz={tz} now={now} />
        </>
      )}

      {/* 5. Reminders + portal options */}
      <section aria-labelledby="school-settings" className="min-w-0">
        <SectionHead id="school-settings" title="Reminders and options" />
        <div className="grid min-w-0 gap-4 md:grid-cols-2">
          <ReminderSettings status={status} onStatus={applyStatus} />
          <PowerschoolOptions status={status} onStatus={applyStatus} />
        </div>
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------------
// pieces
// ---------------------------------------------------------------------------------

function FlashBox({ flash }: { flash: Flash }) {
  if (flash.tone === "fail") return <ErrorBox>{flash.text}</ErrorBox>;
  return (
    <div role="status">
      <Notice tone={flash.tone === "warn" ? "amber" : "indigo"}>{flash.text}</Notice>
    </div>
  );
}

/** A glass panel for grouped lists: no inner padding, so the group rules run edge to edge. */
function ListPanel({ children }: { children: ReactNode }) {
  return <div className="glass min-w-0 overflow-hidden rounded-2xl">{children}</div>;
}

function SectionHead({ id, title, count, tone, action }: { id: string; title: string; count?: number; tone?: "fail"; action?: ReactNode }) {
  return (
    <div className="mb-3 mt-8 flex min-w-0 items-center justify-between gap-3">
      <h2 id={id} className="flex min-w-0 items-baseline gap-2 text-[15px] font-semibold text-fg">
        <span className="truncate">{title}</span>
        {count != null && <span className={cn("num text-[13px] font-medium", tone === "fail" ? "text-danger" : "text-fg-3")}>{count}</span>}
      </h2>
      {action}
    </div>
  );
}

/** How Classroom is read: the owner's To-do pages in JARVIS's browser, or the Classroom API. */
function ModeChoice({ value, disabled, onChange }: { value: SchoolClassroomMode; disabled: boolean; onChange: (m: SchoolClassroomMode) => void }) {
  const options: Array<[SchoolClassroomMode, string]> = [
    ["browser", "Browser sign-in"],
    ["api", "Classroom API"],
  ];
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <span id="classroom-mode-label" className="text-[12px] text-fg-3">
        Read through
      </span>
      <div role="radiogroup" aria-labelledby="classroom-mode-label" className="flex gap-1.5">
        {options.map(([m, label]) => {
          const on = value === m;
          return (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={disabled}
              onClick={() => onChange(m)}
              className={cn(
                "label h-7 rounded-md border px-2.5 transition-state disabled:opacity-50",
                on ? "border-fg bg-fg text-bg" : "border-rule-strong text-fg-2 hover:bg-bg-1 hover:text-fg",
              )}
            >
              {label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** One connection: state, account, sync line, what is wrong and the exact steps left. */
function SourceCard({
  s,
  now,
  accountLabel,
  extra,
  hint,
  hintLive,
  actions,
}: {
  s: SchoolSourceStatus;
  now: number;
  accountLabel: string | null;
  /** Extra controls under the header (the Classroom mode choice). */
  extra?: ReactNode;
  hint: string | null;
  /** The hint describes something in progress (announce it). */
  hintLive?: boolean;
  actions: ReactNode;
}) {
  const info = sourceStateInfo(s.state);
  const ready = s.state === "ready";
  const synced = s.lastSuccessAt ? ` · ${s.courses} course${s.courses === 1 ? "" : "s"}, ${s.assignments} assignment${s.assignments === 1 ? "" : "s"}` : "";
  const showLastError = !!s.lastError && !s.detail.includes(s.lastError);
  // When all is well the detail often just repeats the account shown under the name.
  const showDetail = !!s.detail && !(ready && !!s.account && s.detail.includes(s.account));
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <GraduationCap size={18} strokeWidth={1.75} aria-hidden className={cn("shrink-0", ready ? "text-signal" : "text-fg-3")} />
          <div className="min-w-0">
            <h2 className="truncate text-[15px] font-semibold text-fg">{s.label}</h2>
            {accountLabel && <p className="truncate text-[12px] text-fg-3">{accountLabel}</p>}
          </div>
        </div>
        <Tag tone={info.tone} live={s.syncing} className="shrink-0">
          {s.syncing ? "Syncing" : info.label}
        </Tag>
      </div>

      {extra}

      {s.state !== "needs_setup" && (
        <p className="num text-[12px] text-fg-3">
          {syncLine(s, now)}
          {synced}
        </p>
      )}

      {showDetail && <p className={cn("break-words", ready ? "text-[12px] text-fg-3" : "text-[13px] text-fg-2")}>{s.detail}</p>}

      {!ready && s.missing.length > 0 && (
        <ol className="flex list-decimal flex-col gap-1 pl-5 text-[13px] text-fg">
          {s.missing.map((step, i) => (
            <li key={i} className="break-words pl-0.5 marker:text-fg-3">
              {step}
            </li>
          ))}
        </ol>
      )}

      {showLastError && (
        <p role="alert" className="flex min-w-0 items-start gap-2 text-[12px] text-danger">
          <TriangleAlert size={14} strokeWidth={1.75} aria-hidden className="mt-px shrink-0" />
          <span className="min-w-0 break-words">Last sync failed: {s.lastError}</span>
        </p>
      )}

      {hint && (
        <p role={hintLive ? "status" : undefined} className={cn("text-[12px]", hintLive ? "text-signal" : "text-fg-3")}>
          {hint}
        </p>
      )}

      <div className="mt-auto flex min-w-0 flex-wrap items-center gap-2">{actions}</div>
    </Card>
  );
}

function AssignmentRow({
  a,
  tz,
  now,
  overdue,
  hideCourse,
}: {
  a: SchoolAssignment;
  tz: string;
  now: number;
  overdue?: boolean;
  hideCourse?: boolean;
}) {
  const href = safeHref(a.link);
  const hints = assignmentHints(a);
  const late = overdue ? lateBy(a.dueAt, now) : "";
  const points = a.maxPoints != null && a.maxPoints > 0 ? `${a.maxPoints} pts` : "";
  const meta = [hideCourse ? "" : a.courseName, points].filter(Boolean);
  return (
    <li className="flex min-w-0 items-start gap-3 border-b border-rule py-2.5 last:border-b-0">
      <div className="min-w-0 flex-1">
        {href ? (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="group inline-flex max-w-full items-baseline gap-1.5 text-[13px] font-medium text-fg underline-offset-2 hover:underline"
          >
            <span className="min-w-0 break-words">{a.title}</span>
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden className="shrink-0 translate-y-px text-fg-3 group-hover:text-signal" />
            <span className="sr-only"> (opens in Google Classroom)</span>
          </a>
        ) : (
          <span className="break-words text-[13px] font-medium text-fg">{a.title}</span>
        )}
        {(meta.length > 0 || hints.length > 0) && (
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-fg-3">
            {meta.length > 0 && <span className="min-w-0 truncate">{meta.join(" · ")}</span>}
            {hints.map((h) => (
              <Tag key={h.text} tone={h.tone} bare>
                {h.text}
              </Tag>
            ))}
          </div>
        )}
      </div>
      <div className="num shrink-0 text-right text-[12px] leading-[1.5]">
        <div className={overdue ? "text-fg-2" : "text-fg"}>{formatDue(a, tz, now)}</div>
        {late && <div className="text-danger">{late}</div>}
      </div>
    </li>
  );
}

function GradesSection({ grades, tz, now }: { grades: SchoolGrades; tz: string; now: number }) {
  return (
    <section aria-labelledby="school-grades" className="min-w-0">
      <SectionHead
        id="school-grades"
        title="Grades"
        action={
          grades.source === "none" ? undefined : (
            <Tag tone={grades.source === "powerschool" ? "ok" : "strong"} className="shrink-0">
              {grades.source === "powerschool" ? "PowerSchool" : "From Google Classroom"}
            </Tag>
          )
        }
      />

      {grades.source === "none" ? (
        <Empty>{grades.note || "No grades yet. Sign in to PowerSchool above to see your official grades."}</Empty>
      ) : (
        <>
          {grades.note && (grades.source !== "powerschool" ? (
            <div className="mb-3">
              <Notice tone="amber">{grades.note}</Notice>
            </div>
          ) : (
            <p className="mb-3 text-[12px] text-fg-3">{grades.note}</p>
          ))}

          {grades.recentChanges.length > 0 && (
            <Card className="mb-4">
              <h3 className="label mb-2 text-fg-3">Recent changes</h3>
              <ul className="flex flex-col gap-1.5">
                {grades.recentChanges.map((c, i) => (
                  <li key={`${c.courseName}:${c.term}:${c.at}:${i}`} className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-[13px]">
                    <span className="min-w-0 truncate font-medium text-fg">{c.courseName}</span>
                    <span className="text-fg-3">{c.term}</span>
                    <span className="num text-fg-2">
                      {gradeText(c.oldLetter, c.oldPercent)} <span aria-label="changed to">→</span>{" "}
                      <span className="font-medium text-fg">{gradeText(c.newLetter, c.newPercent)}</span>
                    </span>
                    <span className="num text-[12px] text-fg-3">{relativePast(c.at, now)}</span>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          {grades.classes.length === 0 ? (
            <Empty>No classes found yet.</Empty>
          ) : (
            <div className="grid min-w-0 items-start gap-4 md:grid-cols-2">
              {grades.classes.map((c) => (
                <GradeCard key={c.courseId} c={c} tz={tz} now={now} />
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

const SCORES_SHOWN = 5;

function GradeCard({ c, tz, now }: { c: SchoolGradeClass; tz: string; now: number }) {
  const [all, setAll] = useState(false);
  const who = [c.teacher, c.period].filter(Boolean).join(" · ");
  const attendance = [
    c.absences != null ? `${c.absences} absence${c.absences === 1 ? "" : "s"}` : "",
    c.tardies != null ? `${c.tardies} tard${c.tardies === 1 ? "y" : "ies"}` : "",
  ].filter(Boolean);
  const scores = all ? c.recentScores : c.recentScores.slice(0, SCORES_SHOWN);
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="truncate text-[15px] font-semibold text-fg">{c.courseName}</h3>
          {who && <p className="truncate text-[12px] text-fg-3">{who}</p>}
        </div>
        {c.missing > 0 && (
          <Tag tone="fail" className="shrink-0">
            {`${c.missing} missing`}
          </Tag>
        )}
      </div>

      {c.terms.length > 0 && (
        <ul aria-label="Term grades" className="flex min-w-0 flex-wrap gap-2">
          {c.terms.map((t) => (
            <li key={t.term} className={cn("well min-w-[64px] rounded-xl px-3 py-2", t.current ? "border-signal/50" : "opacity-80")}>
              <div className={cn("label", t.current ? "text-signal" : "text-fg-3")}>
                {t.term}
                {t.current && <span className="sr-only"> (current term)</span>}
              </div>
              <div className="text-[20px] font-semibold leading-[1.3] text-fg">{t.letter?.trim() || (t.percent != null ? formatPercent(t.percent) : "—")}</div>
              {t.letter?.trim() && t.percent != null && <div className="num text-[12px] text-fg-2">{formatPercent(t.percent)}</div>}
            </li>
          ))}
        </ul>
      )}

      {attendance.length > 0 && <p className="num text-[12px] text-fg-3">{attendance.join(" · ")}</p>}

      {c.recentScores.length > 0 && (
        <div className="min-w-0">
          <h4 className="label mb-1 text-fg-3">Recent scores</h4>
          <ul className="border-t border-rule">
            {scores.map((a) => {
              const hints = assignmentHints(a);
              const score = scoreLine(a);
              const when = a.dueAt != null ? formatDue(a, tz, now) : "";
              return (
                <li key={`${a.source}:${a.id}`} className="flex min-w-0 items-start gap-3 border-b border-rule py-2 last:border-b-0">
                  <div className="min-w-0 flex-1">
                    <div className="break-words text-[13px] text-fg">{a.title}</div>
                    <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-fg-3">
                      {[a.category, when].filter(Boolean).length > 0 && <span className="min-w-0 truncate">{[a.category, when].filter(Boolean).join(" · ")}</span>}
                      {hints.map((h) => (
                        <Tag key={h.text} tone={h.tone} bare>
                          {h.text}
                        </Tag>
                      ))}
                    </div>
                  </div>
                  <div className={cn("num shrink-0 text-right text-[12px]", score ? "text-fg" : "text-fg-3")}>{score || (a.exempt ? "—" : "Not graded")}</div>
                </li>
              );
            })}
          </ul>
          {c.recentScores.length > SCORES_SHOWN && (
            <Button variant="ghost" size="sm" className="mt-2" aria-expanded={all} onClick={() => setAll((v) => !v)}>
              {all ? "Show fewer" : `Show all ${c.recentScores.length}`}
            </Button>
          )}
        </div>
      )}

      {c.terms.length === 0 && c.recentScores.length === 0 && <p className="text-[13px] text-fg-3">Nothing posted yet.</p>}
    </Card>
  );
}

// ---------------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------------

/** A labelled switch row: text on the left, the switch on the right. */
function SwitchRow({
  label,
  help,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  help?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex min-w-0 items-start justify-between gap-4">
      <div className="min-w-0">
        <div className="text-[13px] font-medium text-fg">{label}</div>
        {help && <p className="mt-0.5 text-[12px] text-fg-3">{help}</p>}
      </div>
      <Toggle checked={checked} onChange={onChange} label={label} disabled={disabled} className="mt-0.5" />
    </div>
  );
}

function ReminderSettings({ status, onStatus }: { status: SchoolStatus; onStatus: (s: SchoolStatus) => void }) {
  const r = status.reminders;
  const serverLead = formatLeadHours(r.leadHours);
  const [digest, setDigest] = useState(r.digestTime);
  const [lead, setLead] = useState(serverLead);
  const [tag, setTag] = useState(r.tag);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<"save" | "toggle" | "test" | null>(null);
  const [msg, setMsg] = useState<Flash | null>(null);

  // Follow the daemon while the form is untouched (another tab, the agent, a sync).
  useEffect(() => {
    if (dirty) return;
    setDigest(r.digestTime);
    setLead(serverLead);
    setTag(r.tag);
  }, [dirty, r.digestTime, serverLead, r.tag]);

  const leadParse = parseLeadHours(lead);
  const digestOk = isHHMM(digest);
  const tagOk = tag.trim().length >= 1 && tag.trim().length <= 40;
  const valid = leadParse.ok && digestOk && tagOk;
  const channelName = r.channel ? r.channel.charAt(0).toUpperCase() + r.channel.slice(1) : "Telegram";

  const edit = (set: (v: string) => void) => (e: React.ChangeEvent<HTMLInputElement>) => {
    set(e.target.value);
    setDirty(true);
    setMsg(null);
  };

  async function save() {
    if (!leadParse.ok || !digestOk || !tagOk || busy) return;
    setBusy("save");
    setMsg(null);
    try {
      onStatus(await api.schoolUpdateSettings({ reminders: { digestTime: digest, leadHours: leadParse.value, tag: tag.trim() } }));
      setDirty(false);
      setMsg({ tone: "ok", text: "Saved." });
    } catch (e) {
      setMsg({ tone: "fail", text: (e as Error).message || "Could not save" });
    } finally {
      setBusy(null);
    }
  }

  async function setEnabled(enabled: boolean) {
    if (busy) return;
    setBusy("toggle");
    setMsg(null);
    try {
      onStatus(await api.schoolUpdateSettings({ reminders: { enabled } }));
    } catch (e) {
      setMsg({ tone: "fail", text: (e as Error).message || "Could not save" });
    } finally {
      setBusy(null);
    }
  }

  async function sendTest() {
    if (busy) return;
    setBusy("test");
    setMsg(null);
    try {
      const res = await api.schoolTestReminder();
      setMsg(res.ok ? { tone: "ok", text: `Test message sent to ${channelName}.` } : { tone: "fail", text: res.error || "The test message was not delivered." });
    } catch (e) {
      setMsg({ tone: "fail", text: (e as Error).message || "The test message was not delivered." });
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card className="flex flex-col gap-4">
      <div className="flex min-w-0 items-center gap-2.5">
        <BellRing size={18} strokeWidth={1.75} aria-hidden className={cn("shrink-0", r.enabled ? "text-signal" : "text-fg-3")} />
        <h3 className="min-w-0 truncate text-[15px] font-semibold text-fg">Reminders</h3>
      </div>

      <SwitchRow
        label="Send school reminders"
        help={`Due-soon nudges, overdue notices, the weekday digest and grade changes go to ${channelName}. Quiet hours are respected.`}
        checked={r.enabled}
        disabled={busy !== null}
        onChange={setEnabled}
      />

      {!r.channelReady && (
        <div role="alert" className="flex min-w-0 items-start gap-2 rounded-xl border border-signal/35 bg-signal/10 px-3.5 py-2.5 text-[13px] text-fg">
          <TriangleAlert size={15} strokeWidth={1.75} aria-hidden className="mt-0.5 shrink-0 text-signal" />
          <span className="min-w-0 break-words">{r.channelDetail || `${channelName} cannot deliver right now, so reminders are not going out.`}</span>
        </div>
      )}
      {r.lastError && (
        <p role="alert" className="break-words text-[12px] text-danger">
          Last delivery failed: {r.lastError}
        </p>
      )}

      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <Field label="Daily digest time" hint="Weekdays, your local time." error={digestOk ? undefined : "Use HH:MM, for example 15:30."}>
          {(p) => <Input {...p} type="time" value={digest} onChange={edit(setDigest)} />}
        </Field>
        <Field
          label="Nudge this many hours before"
          hint="Comma separated, for example 24, 2."
          error={leadParse.ok ? undefined : leadParse.error}
        >
          {(p) => <Input {...p} inputMode="decimal" value={lead} onChange={edit(setLead)} placeholder="24, 2" />}
        </Field>
        <Field
          label="Message tag"
          hint="The first line of every school message."
          error={tagOk ? undefined : "1 to 40 characters."}
          className="sm:col-span-2"
        >
          {(p) => <Input {...p} value={tag} onChange={edit(setTag)} maxLength={40} placeholder="🎓 SCHOOL" />}
        </Field>
      </div>

      <div className="mt-auto flex min-w-0 flex-wrap items-center gap-2">
        <Button variant="primary" onClick={save} disabled={!dirty || !valid || busy !== null}>
          {busy === "save" ? <Spinner label="Saving" /> : "Save"}
        </Button>
        <Button
          variant="secondary"
          onClick={sendTest}
          disabled={busy !== null}
          icon={busy === "test" ? <Spinner label="Sending" /> : <Send {...ICON} />}
          title={`Send one tagged test message to ${channelName}`}
        >
          Send test message
        </Button>
        {r.lastSentAt && <span className="num text-[12px] text-fg-3">Last sent {relativePast(r.lastSentAt, Date.now())}</span>}
      </div>
      {msg && (
        <p role={msg.tone === "fail" ? "alert" : "status"} className={cn("break-words text-[12px]", msg.tone === "fail" ? "text-danger" : "text-ok")}>
          {msg.text}
        </p>
      )}
    </Card>
  );
}

function PowerschoolOptions({ status, onStatus }: { status: SchoolStatus; onStatus: (s: SchoolStatus) => void }) {
  const ps = status.powerschoolSettings;
  const [url, setUrl] = useState(ps.url);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Flash | null>(null);

  useEffect(() => {
    if (!dirty) setUrl(ps.url);
  }, [dirty, ps.url]);

  const urlOk = /^https:\/\/[^\s/]+/i.test(url.trim()) && url.trim().length <= 200;

  async function update(body: Parameters<typeof api.schoolUpdateSettings>[0], done?: () => void) {
    if (busy) return;
    setBusy(true);
    setMsg(null);
    try {
      onStatus(await api.schoolUpdateSettings(body));
      done?.();
    } catch (e) {
      setMsg({ tone: "fail", text: (e as Error).message || "Could not save" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="flex flex-col gap-4">
      <div className="flex min-w-0 items-center gap-2.5">
        <GraduationCap size={18} strokeWidth={1.75} aria-hidden className="shrink-0 text-fg-3" />
        <h3 className="min-w-0 truncate text-[15px] font-semibold text-fg">PowerSchool options</h3>
      </div>

      <Field
        label="Portal address"
        hint="JARVIS only ever opens pages on this address. Changing it means signing in again."
        error={urlOk ? undefined : "Use the portal's https:// address."}
      >
        {(p) => (
          <Input
            {...p}
            type="url"
            inputMode="url"
            autoCapitalize="none"
            spellCheck={false}
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
              setDirty(true);
              setMsg(null);
            }}
            placeholder="https://oldsaybrookschools.powerschool.com"
          />
        )}
      </Field>

      <SwitchRow
        label="Renew session automatically"
        help="When the portal session expires, press its own SSO button and let the browser's saved school sign-in log back in. Off: you sign in again by hand."
        checked={ps.autoRenewSession}
        disabled={busy}
        onChange={(v) => update({ powerschool: { autoRenewSession: v } })}
      />
      <SwitchRow
        label="Save fetched pages for debugging"
        help="Keeps a copy of each fetched PowerSchool page, and of the Classroom To-do pages in browser mode, so the parsers can be tuned. Files stay on this Mac under the JARVIS data folder (school-debug)."
        checked={ps.debugCapture}
        disabled={busy}
        onChange={(v) => update({ powerschool: { debugCapture: v } })}
      />

      <Field
        label="Current quarter"
        hint={
          status.term.current
            ? `Highlighting ${status.term.current.label}: work due before ${status.term.current.start} is left out of due, overdue and reminders.`
            : "Auto picks the quarter PowerSchool says is running. Sync PowerSchool once to learn the quarter dates."
        }
      >
        {() => (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <select
              className="rounded-md border border-white/15 bg-white/5 px-2 py-1.5 text-sm"
              value={status.term.quarter}
              disabled={busy}
              onChange={(e) => update({ term: { quarter: e.target.value as "auto" | "Q1" | "Q2" | "Q3" | "Q4" } })}
            >
              <option value="auto">Auto</option>
              {(["Q1", "Q2", "Q3", "Q4"] as const).map((q) => {
                const k = status.term.known.find((t) => t.term === q);
                return (
                  <option key={q} value={q}>
                    {k ? `${q} (${k.begin} to ${k.end})` : q}
                  </option>
                );
              })}
            </select>
            <Input
              type="date"
              aria-label="Custom quarter start"
              value={status.term.start ?? ""}
              disabled={busy}
              onChange={(e) => update({ term: { start: e.target.value || null } })}
            />
            {status.term.start && (
              <Button disabled={busy} onClick={() => update({ term: { start: null } })}>
                Clear start date
              </Button>
            )}
          </div>
        )}
      </Field>

      <div className="mt-auto flex min-w-0 flex-wrap items-center gap-2">
        <Button
          variant="primary"
          disabled={!dirty || !urlOk || busy}
          onClick={() =>
            update({ powerschool: { url: url.trim() } }, () => {
              setDirty(false);
              setMsg({ tone: "ok", text: "Saved." });
            })
          }
        >
          {busy && dirty ? <Spinner label="Saving" /> : "Save address"}
        </Button>
      </div>
      {msg && (
        <p role={msg.tone === "fail" ? "alert" : "status"} className={cn("break-words text-[12px]", msg.tone === "fail" ? "text-danger" : "text-ok")}>
          {msg.text}
        </p>
      )}
    </Card>
  );
}
