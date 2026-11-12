"use client";
// QUEUE: pending iMessage approvals (proxy replies + owner texts) and pending
// auto-sends, newest first. J/K move, A approve (send an auto-send now), D deny (or cancel an auto-send).
import { useEffect, useMemo, useRef, useState } from "react";
import type { Approval } from "@jarvis/shared";
import { api, apiErrorText, imessageApi, type IMessageContact, type IMessageLogEntry, type IMessageSettings } from "@/lib/api";
import { buildQueue, contactLabel, maskHandle, pendingDueAt, queueShortcut, type QueueItem } from "@/lib/imessage";
import { fmtDateTime } from "@/lib/format";
import { Button, cn, Kbd, Spinner, Tag } from "@/components/primitives";
import { CountdownTag, EmptyRow, Flash, PaneHeader, PaneState, PolicyTag, useNow, VoiceTag } from "./shared";

export function QueueView({
  approvals,
  approvalsError,
  log,
  logError,
  loading,
  contacts,
  settings,
  active,
  onChanged,
  onRetry,
}: {
  approvals: Approval[] | null;
  approvalsError: unknown;
  log: IMessageLogEntry[] | null;
  logError: unknown;
  loading: boolean;
  contacts: IMessageContact[];
  settings: IMessageSettings | null;
  active: boolean;
  onChanged: () => void;
  onRetry: () => void;
}) {
  const items = useMemo(() => buildQueue(approvals ?? [], log ?? []), [approvals, log]);
  const byHandle = useMemo(() => new Map(contacts.map((c) => [c.handleNorm, c])), [contacts]);
  const [selKey, setSelKey] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const now = useNow(active && items.some((i) => i.kind === "autosend"));
  const listRef = useRef<HTMLOListElement>(null);

  const idx = Math.max(0, items.findIndex((i) => i.key === selKey));
  const sel = items[idx] ?? null;

  useEffect(() => {
    if (sel && sel.key !== selKey) setSelKey(sel.key);
  }, [sel, selKey]);

  async function act(it: QueueItem, action: "approve" | "deny") {
    if (busy) return;
    setBusy(it.key);
    setMsg(null);
    try {
      if (it.kind === "autosend") {
        if (!it.entry) return;
        if (action === "approve") {
          const r = await imessageApi.sendNow(it.entry.id);
          setMsg({ ok: r.entry.status !== "failed", text: `Auto-send to ${label(it)} sent now · ${r.entry.status.toUpperCase()}` });
        } else {
          await imessageApi.cancelPending(it.entry.id);
          setMsg({ ok: true, text: `Auto-send to ${label(it)} cancelled.` });
        }
      } else if (it.approval) {
        const r = await api.resolveApproval(it.approval.id, action);
        setMsg({ ok: true, text: `${r.status.toUpperCase()} ${r.code} · ${label(it)}` });
      }
      onChanged();
    } catch (e) {
      setMsg({ ok: false, text: apiErrorText(e) });
    } finally {
      setBusy(null);
    }
  }

  const label = (it: QueueItem) => {
    const c = it.handle ? byHandle.get(it.handle) : null;
    if (c) return contactLabel(c.displayName, c.handleNorm);
    if (it.name) return `${it.name}${it.to ? ` (${it.to})` : ""}`;
    return it.handle ? maskHandle(it.handle) : it.to ?? "unknown";
  };

  // Keyboard: only while this tab is shown and focus is not in a text field.
  const stateRef = useRef({ items, idx, act });
  stateRef.current = { items, idx, act };
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const a = queueShortcut(e);
      if (!a) return;
      const { items: list, idx: i, act: run } = stateRef.current;
      if (!list.length) return;
      e.preventDefault();
      if (a === "next" || a === "prev") {
        const n = a === "next" ? Math.min(list.length - 1, i + 1) : Math.max(0, i - 1);
        setSelKey(list[n].key);
        document.getElementById(`queue-${list[n].key}`)?.scrollIntoView({ block: "nearest" });
      } else {
        void run(list[i], a);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PaneHeader title={`Queue (${items.length})`}>
        <span className="label hidden items-center gap-2 text-fg-3 sm:flex" aria-label="Keyboard shortcuts: J next, K previous, A approve or send now, D deny or cancel">
          <Kbd>J</Kbd>
          <Kbd>K</Kbd> move
          <Kbd>A</Kbd> approve
          <Kbd>D</Kbd> deny / cancel
        </span>
      </PaneHeader>
      <Flash msg={msg} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <PaneState loading={loading} error={approvalsError ?? logError} hasData={approvals !== null || log !== null} what="Queue" onRetry={onRetry} rows={4}>
          {items.length === 0 ? (
            <EmptyRow title="Queue empty">No drafts waiting for approval and no auto-sends counting down.</EmptyRow>
          ) : (
            <ol ref={listRef} aria-label="Pending items">
              {items.map((it, i) => {
                const c = it.handle ? byHandle.get(it.handle) ?? null : null;
                const selected = i === idx;
                const working = busy === it.key;
                return (
                  <li
                    key={it.key}
                    id={`queue-${it.key}`}
                    aria-current={selected ? "true" : undefined}
                    onClick={() => setSelKey(it.key)}
                    className={cn("relative min-w-0 border-b border-rule px-3 py-3", selected && "bg-bg-1")}
                  >
                    {selected && <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-signal" />}
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      {it.kind === "autosend" && it.entry ? (
                        <CountdownTag dueAt={pendingDueAt(it.entry, settings?.autoSendDelaySec ?? 30)} now={now} />
                      ) : (
                        <Tag tone="signal">{it.kind === "reply" ? "REPLY · APPROVAL" : "OUTBOUND TEXT · APPROVAL"}</Tag>
                      )}
                      <span className="min-w-0 truncate text-[13px] font-medium text-fg">{label(it)}</span>
                      {c && <PolicyTag policy={c.policy} />}
                      {it.entry?.voice && <VoiceTag voice={it.entry.voice} />}
                      <time className="mono ml-auto shrink-0 text-[11px] text-fg-3" dateTime={new Date(it.at).toISOString()}>
                        {fmtDateTime(it.at)}
                      </time>
                    </div>
                    {it.inbound && (
                      <div className="mt-2 min-w-0 border-l border-rule-strong pl-3">
                        <p className="label text-fg-3">In reply to · {fmtDateTime(it.inbound.at)}</p>
                        <p className="whitespace-pre-wrap break-words text-[13px] text-fg-2">{it.inbound.text}</p>
                      </div>
                    )}
                    <div className="mt-2 min-w-0">
                      <p className="label text-fg-3">{it.kind === "autosend" ? "Will send" : "Draft"}</p>
                      <p className="whitespace-pre-wrap break-words text-[15px] text-fg">{it.text}</p>
                      {it.entry?.reason && <p className="mono mt-1 break-words text-[11px] text-fg-3">Reason: {it.entry.reason}</p>}
                    </div>
                    <div className="mt-3 flex min-w-0 flex-wrap items-center gap-2">
                      {it.approval && (
                        <span className="mono text-[11px] text-fg-2">
                          Code <span className="text-fg">{it.approval.code}</span>
                        </span>
                      )}
                      <span className="ml-auto flex items-center gap-2">
                        {working && <Spinner label="Working" />}
                        {it.kind === "autosend" ? (
                          <>
                            <Button size="md" variant="danger" onClick={(e) => { e.stopPropagation(); void act(it, "deny"); }} disabled={!!busy} aria-label={`Cancel auto-send to ${label(it)}`}>
                              Cancel
                            </Button>
                            <Button size="md" variant={selected ? "primary" : "secondary"} onClick={(e) => { e.stopPropagation(); void act(it, "approve"); }} disabled={!!busy} aria-label={`Send auto-send to ${label(it)} now`}>
                              Send now
                            </Button>
                          </>
                        ) : (
                          <>
                            <Button size="md" variant="secondary" onClick={(e) => { e.stopPropagation(); void act(it, "deny"); }} disabled={!!busy} aria-label={`Deny ${it.approval?.code ?? ""}`}>
                              Deny
                            </Button>
                            <Button size="md" variant={selected ? "primary" : "secondary"} onClick={(e) => { e.stopPropagation(); void act(it, "approve"); }} disabled={!!busy} aria-label={`Approve ${it.approval?.code ?? ""}`}>
                              Approve
                            </Button>
                          </>
                        )}
                      </span>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </PaneState>
      </div>
      <div className="label flex h-8 shrink-0 items-center gap-3 border-t border-rule px-3 text-fg-3 sm:hidden">
        <span><Kbd>J</Kbd>/<Kbd>K</Kbd> move</span>
        <span><Kbd>A</Kbd> approve</span>
        <span><Kbd>D</Kbd> deny</span>
      </div>
    </div>
  );
}
