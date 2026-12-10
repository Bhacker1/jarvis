"use client";
// School-mode indicator (docs/SCHOOL.md). Hidden until the School module is connected;
// prominent when anything is overdue or due within 24 h; a quiet link otherwise.
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { GraduationCap } from "lucide-react";
import { SCHOOL_GLOBAL_KIND, type SchoolStatus } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useGlobalEvents } from "@/lib/ws";
import { chipAriaLabel, chipText, chipUrgent } from "@/lib/school";
import { cn } from "../primitives";

const REFRESH_MS = 5 * 60_000;

/** School status for the chip: fetched on mount, on every `school` WS event and every
 *  five minutes while the tab is visible. Failures stay silent (the chip just hides). */
export function useSchoolChipStatus(): SchoolStatus | null {
  const [status, setStatus] = useState<SchoolStatus | null>(null);
  const seq = useRef(0);
  const lastFetch = useRef(0);

  const load = useCallback(() => {
    const mine = ++seq.current;
    lastFetch.current = Date.now();
    api
      .schoolStatus()
      .then((s) => {
        if (mine === seq.current) setStatus(s);
      })
      .catch(() => {
        /* silent: an older answer stays, a first failure leaves the chip hidden */
      });
  }, []);

  useEffect(() => {
    load();
    const tick = () => {
      if (document.visibilityState === "visible") load();
    };
    const id = setInterval(tick, REFRESH_MS);
    // Coming back to the tab after a while: the "due within 24 h" count has moved on.
    const onVisible = () => {
      if (document.visibilityState === "visible" && Date.now() - lastFetch.current > 60_000) load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      seq.current++;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  useGlobalEvents([SCHOOL_GLOBAL_KIND], load);
  return status;
}

/** `compact` (phone top bar): the cap and the two counts. Full (sidebar): "School · 2 due · 16 overdue". */
export function SchoolChip({ status, compact, className }: { status: SchoolStatus | null; compact?: boolean; className?: string }) {
  if (!status?.connected) return null;
  const c = status.counts;
  const urgent = chipUrgent(c);
  const due = c.dueSoon > 0 ? c.dueSoon : 0;
  const overdue = c.overdue > 0 ? c.overdue : 0;

  if (compact) {
    return (
      <Link
        href="/school"
        aria-label={chipAriaLabel(c)}
        title={chipText(c)}
        className={cn(
          "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full text-[11px] font-medium leading-none transition-state",
          urgent ? "bg-signal/15 px-2 text-signal" : "w-7 justify-center text-fg-3 hover:bg-bg-2 hover:text-fg",
          className,
        )}
      >
        <GraduationCap size={15} strokeWidth={1.75} aria-hidden className="shrink-0" />
        {urgent && (
          <span aria-hidden className="num flex items-center gap-1">
            {due > 0 && (
              <span>
                {due}
                <span className="hidden min-[420px]:inline"> due</span>
              </span>
            )}
            {due > 0 && overdue > 0 && <span className="text-fg-3">·</span>}
            {overdue > 0 && (
              <span className="text-danger">
                {overdue}
                <span className="hidden min-[420px]:inline"> overdue</span>
              </span>
            )}
          </span>
        )}
      </Link>
    );
  }

  return (
    <Link
      href="/school"
      aria-label={chipAriaLabel(c)}
      className={cn(
        "flex h-8 min-w-0 items-center gap-2 rounded-[10px] px-3 text-[12px] font-medium leading-none transition-state",
        urgent
          ? "border border-signal/30 bg-signal/12 text-signal shadow-[inset_0_1px_0_rgb(255_255_255/0.06)] hover:bg-signal/20"
          : "text-fg-3 hover:bg-bg-1 hover:text-fg-2",
        className,
      )}
    >
      <GraduationCap size={15} strokeWidth={1.75} aria-hidden className="shrink-0" />
      <span aria-hidden className="num min-w-0 flex-1 truncate">
        School
        {due > 0 && <> · {due} due</>}
        {overdue > 0 && (
          <>
            {" · "}
            <span className="text-danger">{overdue} overdue</span>
          </>
        )}
      </span>
    </Link>
  );
}
