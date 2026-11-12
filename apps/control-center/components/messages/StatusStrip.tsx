"use client";
// Always-visible strip: kill switch, Mac setup health, counts.
import { useState } from "react";
import Link from "next/link";
import { apiErrorText, imessageApi, type IMessageStatus } from "@/lib/api";
import { Button, cn, Spinner, Tag, Toggle } from "@/components/primitives";
import { ErrorRow } from "./shared";

type Health = { key: string; ok: boolean | null; okLabel: string; badLabel: string; hint: string };

export function healthChecks(s: IMessageStatus): Health[] {
  return [
    {
      key: "fda",
      ok: s.fullDiskAccess.ok,
      okLabel: "FULL DISK ACCESS",
      badLabel: "NO FULL DISK ACCESS",
      hint: `${s.fullDiskAccess.reason}. System Settings → Privacy & Security → Full Disk Access: enable the process running the daemon (bun, Terminal or JARVIS.app), then restart the daemon.`,
    },
    {
      key: "messages",
      ok: s.messagesRunning,
      okLabel: "MESSAGES RUNNING",
      badLabel: s.messagesRunning === null ? "MESSAGES UNKNOWN" : "MESSAGES CLOSED",
      hint:
        s.messagesRunning === null
          ? `Cannot check Messages.app on ${s.platform}; the daemon must run on the Mac signed in to Messages.`
          : "Open Messages.app and keep it open: sends fail while it is closed.",
    },
    {
      key: "inbound",
      ok: s.inbound,
      okLabel: "INBOUND ON",
      badLabel: "INBOUND OFF",
      hint: "Set channels.imessage.inbound = true in Connectors → Channels → iMessage. Until then no texts are read.",
    },
  ];
}

export function StatusStrip({
  status,
  error,
  loading,
  onChanged,
  pendingApprovals,
  sentToday,
}: {
  status: IMessageStatus | null;
  error: unknown;
  loading: boolean;
  onChanged: () => void;
  pendingApprovals: number;
  sentToday: number | null;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const enabled = status?.enabled ?? false;

  async function setEnabled(v: boolean) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await imessageApi.setEnabled(v);
      setMsg({ ok: true, text: r.enabled ? "iMessage enabled." : `Kill switch engaged.${r.cancelled ? ` ${r.cancelled} queued auto-send${r.cancelled === 1 ? "" : "s"} cancelled.` : ""}` });
      setConfirming(false);
      onChanged();
    } catch (e) {
      setMsg({ ok: false, text: apiErrorText(e) });
    } finally {
      setBusy(false);
    }
  }

  const onToggle = (v: boolean) => {
    if (v) setConfirming(true);
    else void setEnabled(false);
  };

  const checks = status ? healthChecks(status) : [];
  const failing = checks.filter((c) => c.ok !== true);

  return (
    <section aria-label="iMessage status" className="shrink-0 border-b border-rule">
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Toggle
            checked={enabled}
            onChange={onToggle}
            disabled={!status || busy}
            label={enabled ? "iMessage enabled. Turn off to engage the kill switch." : "Kill switch engaged. Turn on to enable iMessage."}
          />
          {status ? (
            enabled ? (
              <Tag tone="strong">IMESSAGE ENABLED</Tag>
            ) : (
              <Tag tone="signal">DISABLED · KILL SWITCH ENGAGED</Tag>
            )
          ) : loading ? (
            <Spinner label="Loading iMessage status" />
          ) : (
            <Tag tone="muted">STATUS UNKNOWN</Tag>
          )}
          {busy && <Spinner label="Updating kill switch" />}
        </div>

        {checks.length > 0 && (
          <ul aria-label="Setup health" className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            {checks.map((c) => (
              <li key={c.key} className="min-w-0">
                <Tag tone={c.ok === true ? "muted" : c.ok === null ? "default" : "fail"} title={c.ok === true ? undefined : c.hint}>
                  {c.ok === true ? c.okLabel : c.badLabel}
                </Tag>
              </li>
            ))}
          </ul>
        )}

        <dl className="ml-auto flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
          <Count label="Approvals" value={pendingApprovals} signal={pendingApprovals > 0} />
          <Count label="Auto-sends" value={status?.counts.pending ?? null} signal={(status?.counts.pending ?? 0) > 0} />
          <Count label="Sent today" value={sentToday} />
        </dl>
      </div>

      {confirming && (
        <div role="alertdialog" aria-label="Confirm enabling iMessage" className="flex min-w-0 flex-wrap items-center gap-3 border-t border-rule px-3 py-2 outline outline-1 -outline-offset-1 outline-signal">
          <p className="min-w-0 flex-1 text-[13px] text-fg">
            Enable iMessage? JARVIS will start answering listed contacts by their policy: auto-sends go out after the delay, drafts wait for your approval.
          </p>
          <Button variant="primary" size="sm" onClick={() => setEnabled(true)} disabled={busy} autoFocus>
            Confirm enable
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setConfirming(false)} disabled={busy}>
            Cancel
          </Button>
        </div>
      )}

      {failing.length > 0 && (
        <ul aria-label="Setup fixes" className="border-t border-rule">
          {failing.map((c) => (
            <li key={c.key} className="flex min-w-0 items-baseline gap-3 px-3 py-1">
              <span className="label w-[120px] shrink-0 truncate text-fg-3 md:w-[160px]">{c.badLabel}</span>
              <span className="min-w-0 flex-1 break-words text-[11px] text-fg-2 md:truncate" title={c.hint}>
                {c.hint}
              </span>
              {c.key === "inbound" && (
                <Link href="/connectors" className="label shrink-0 text-fg-2 underline underline-offset-2 hover:text-fg">
                  Connectors
                </Link>
              )}
            </li>
          ))}
        </ul>
      )}

      {msg && (
        <p role={msg.ok ? "status" : "alert"} className={cn("mono border-t border-rule px-3 py-1 text-[11px]", msg.ok ? "text-fg-2" : "text-fg outline outline-1 -outline-offset-1 outline-signal")}>
          {!msg.ok && <span className="text-signal">[FAILED] </span>}
          {msg.text}
        </p>
      )}
      {error && !status ? <ErrorRow error={error} what="Status" onRetry={onChanged} /> : null}
    </section>
  );
}

function Count({ label, value, signal }: { label: string; value: number | null; signal?: boolean }) {
  return (
    <div className="flex items-baseline gap-1.5">
      <dt className="label text-fg-3">{label}</dt>
      <dd className={cn("num mono text-[13px]", signal ? "text-signal" : "text-fg")}>{value ?? "—"}</dd>
    </div>
  );
}
