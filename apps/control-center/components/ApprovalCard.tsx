"use client";
import { useState } from "react";
import { ShieldAlert, Check, X, Clock } from "lucide-react";
import type { Approval } from "@jarvis/shared";
import { api } from "@/lib/api";
import { Button, cn } from "./ui";
import { RiskBadge, Expandable, JsonView, fmtTime } from "./mk2";
import { StateLabel, Tag } from "./primitives";
import { timeAgo } from "@/lib/format";

/** Inline approval card: effect, risk, code, the tool input, Approve/Deny.
 *  Optimistic: flips to the chosen state immediately; reverts on error. */
export function ApprovalCard({
  approval,
  onResolved,
  compact,
}: {
  approval: Approval;
  onResolved?: (a: Approval) => void;
  compact?: boolean;
}) {
  const [local, setLocal] = useState<Approval>(approval);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  // Follow upstream updates (WS approval_resolved) unless we are mid-flight.
  const a = busy ? local : approval.status !== local.status && approval.status !== "pending" ? approval : local;
  const pending = a.status === "pending";
  const expired = pending && a.expiresAt && a.expiresAt < Date.now();

  async function decide(decision: "approve" | "deny") {
    setErr(null);
    setBusy(decision);
    const optimistic: Approval = { ...a, status: decision === "approve" ? "approved" : "denied", resolvedAt: Date.now(), resolvedVia: "web" };
    setLocal(optimistic);
    try {
      const r = await api.resolveApproval(a.id, decision);
      setLocal(r);
      onResolved?.(r);
    } catch (e) {
      setLocal(approval);
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      className={cn(
        "border p-4",
        pending ? "border-signal" : a.status === "denied" ? "border-signal" : "border-rule",
      )}
    >
      <div className="flex items-start gap-3">
        <div
          className={cn(
            "grid h-8 w-8 shrink-0 place-items-center border",
            pending ? "border-signal text-signal" : "border-rule text-fg-3",
          )}
        >
          <ShieldAlert size={16} strokeWidth={1.5} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <StateLabel state={pending ? "waiting" : a.status} />
            <RiskBadge risk={a.risk} />
            <Tag tone={pending ? "strong" : "muted"} title="Say this code on any channel to decide">
              code {a.code}
            </Tag>
          </div>
          <p className="mt-1.5 text-sm text-fg">{a.effect}</p>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg-3">
            <span className="mono">{a.toolName}</span>
            <span>{timeAgo(a.createdAt)}</span>
            {pending && a.expiresAt && (
              <span className="flex items-center gap-1">
                <Clock size={16} strokeWidth={1.5} /> expires {fmtTime(a.expiresAt)}
              </span>
            )}
            {a.resolvedVia && <span>via {a.resolvedVia}</span>}
          </div>
          {!compact && a.input !== undefined && a.input !== null && (
            <Expandable summary="Show tool input" className="mt-2">
              <JsonView value={a.input} maxHeight="max-h-40" />
            </Expandable>
          )}
          {err && (
            <div role="alert" className="mono mt-2 text-[11px] text-fg">
              <span className="text-signal">[FAILED]</span> {err}
            </div>
          )}
        </div>
      </div>
      {pending && !expired && (
        <div className="mt-3 flex gap-2">
          <Button variant="primary" size="sm" onClick={() => decide("approve")} disabled={!!busy} className="flex-1 sm:flex-none">
            <Check size={16} strokeWidth={1.5} aria-hidden /> Approve
          </Button>
          <Button variant="danger" size="sm" onClick={() => decide("deny")} disabled={!!busy} className="flex-1 sm:flex-none">
            <X size={16} strokeWidth={1.5} aria-hidden /> Deny
          </Button>
        </div>
      )}
      {expired && <div className="mt-2 text-xs text-fg-3">This request has expired.</div>}
    </div>
  );
}
