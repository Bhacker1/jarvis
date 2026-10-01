"use client";
import { useState } from "react";
import { motion } from "framer-motion";
import { ShieldAlert, Check, X, Clock } from "lucide-react";
import type { Approval } from "@jarvis/shared";
import { api } from "@/lib/api";
import { Button, cn } from "./ui";
import { RiskBadge, Pill, Expandable, JsonView, fmtTime } from "./mk2";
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

  const tone = a.status === "approved" ? "emerald" : a.status === "denied" ? "red" : a.status === "expired" ? "zinc" : "amber";

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      className={cn(
        "rounded-2xl border p-4",
        pending ? "border-amber-400/30 bg-amber-500/[0.07]" : "border-white/10 bg-white/[0.03]",
      )}
    >
      <div className="flex items-start gap-3">
        <div
          className={cn(
            "grid h-9 w-9 shrink-0 place-items-center rounded-xl",
            pending ? "bg-amber-400/15 text-amber-300" : "bg-white/5 text-zinc-400",
          )}
        >
          <ShieldAlert size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              {pending ? "Approval required" : `Approval ${a.status}`}
            </span>
            <RiskBadge risk={a.risk} />
            <Pill tone={tone} title="Say this code on any channel to decide">
              code {a.code}
            </Pill>
          </div>
          <p className="mt-1.5 text-sm text-zinc-100">{a.effect}</p>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500">
            <span className="mono">{a.toolName}</span>
            <span>{timeAgo(a.createdAt)}</span>
            {pending && a.expiresAt && (
              <span className="flex items-center gap-1">
                <Clock size={11} /> expires {fmtTime(a.expiresAt)}
              </span>
            )}
            {a.resolvedVia && <span>via {a.resolvedVia}</span>}
          </div>
          {!compact && a.input !== undefined && a.input !== null && (
            <Expandable summary="Show tool input" className="mt-2">
              <JsonView value={a.input} maxHeight="max-h-40" />
            </Expandable>
          )}
          {err && <div className="mt-2 text-xs text-red-300">{err}</div>}
        </div>
      </div>
      {pending && !expired && (
        <div className="mt-3 flex gap-2">
          <Button variant="success" size="sm" onClick={() => decide("approve")} disabled={!!busy} className="flex-1 sm:flex-none">
            <Check size={14} className="mr-1 inline" /> Approve
          </Button>
          <Button variant="danger" size="sm" onClick={() => decide("deny")} disabled={!!busy} className="flex-1 sm:flex-none">
            <X size={14} className="mr-1 inline" /> Deny
          </Button>
        </div>
      )}
      {expired && <div className="mt-2 text-xs text-zinc-500">This request has expired.</div>}
    </motion.div>
  );
}
