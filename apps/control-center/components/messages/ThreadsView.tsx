"use client";
// THREADS: thread list | conversation | contact panel. Three panes on desktop
// (each scrolls on its own), one pane at a time with back navigation on mobile.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Plus, UserRound } from "lucide-react";
import {
  apiErrorText,
  imessageApi,
  type IMessageContact,
  type IMessageSettings,
  type IMessageStatus,
  type IMessageThreadDetail,
  type IMessageThreadSummary,
  type TextContactResult,
} from "@/lib/api";
import { buildTimeline, contactLabel, maskHandle, UNCONFIRMED_HINT, type TimelineItem } from "@/lib/imessage";
import { fmtDateTime, fmtTime } from "@/lib/format";
import { Button, cn, Tag } from "@/components/primitives";
import { Composer, type ComposerTarget } from "./Composer";
import { ContactPanel } from "./ContactPanel";
import { FirstRun } from "./FirstRun";
import { CountdownTag, EmptyRow, LogStatusTag, PaneHeader, PaneState, PolicyTag, useLoad, useNow, VoiceTag } from "./shared";

type Pane = "list" | "conv" | "contact";
export type ThreadSelection = { id: string; compose?: boolean } | { id: "__new__"; compose: true } | null;

export function ThreadsView({
  threads,
  threadsError,
  threadsLoading,
  reloadThreads,
  contacts,
  settings,
  status,
  rev,
  selection,
  onSelect,
  onChanged,
  onOpenQueue,
}: {
  threads: IMessageThreadSummary[] | null;
  threadsError: unknown;
  threadsLoading: boolean;
  reloadThreads: () => void;
  contacts: IMessageContact[];
  settings: IMessageSettings | null;
  status: IMessageStatus | null;
  rev: number;
  selection: ThreadSelection;
  onSelect: (s: ThreadSelection) => void;
  onChanged: () => void;
  onOpenQueue: () => void;
}) {
  const [pane, setPane] = useState<Pane>(selection ? "conv" : "list");
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const byHandle = useMemo(() => new Map(contacts.map((c) => [c.handleNorm, c])), [contacts]);
  const sorted = useMemo(() => [...(threads ?? [])].sort((a, b) => b.last.at - a.last.at), [threads]);

  const selId = selection && selection.id !== "__new__" ? selection.id : null;
  const isNew = selection?.id === "__new__";

  useEffect(() => {
    if (selection) setPane("conv");
  }, [selection]);
  useEffect(() => {
    if (selection?.compose) {
      const t = setTimeout(() => composerRef.current?.focus(), 50);
      return () => clearTimeout(t);
    }
  }, [selection]);

  const detail = useLoad<IMessageThreadDetail | null>(() => (selId ? imessageApi.thread(selId) : Promise.resolve(null)), [selId, rev]);
  // Drop the previous thread's data as soon as the selection changes.
  const { setData: setDetail } = detail;
  useEffect(() => setDetail(null), [selId, setDetail]);
  const d = selId ? detail.data : null;

  const summary = sorted.find((t) => t.id === selId) ?? null;
  const isGroup = d?.isGroup ?? summary?.isGroup ?? false;
  const panelHandle = selId ? (isGroup ? summary?.handleNorm ?? d?.log[0]?.handleNorm ?? null : d?.id ?? selId) : null;
  const panelContact = panelHandle ? byHandle.get(panelHandle) ?? (isGroup ? null : d?.contact ?? null) : null;
  const name = panelContact?.displayName ?? summary?.contact?.displayName ?? null;
  const title = selId ? (isGroup ? `Group ${maskHandle(selId)}` : contactLabel(name, panelHandle ?? selId)) : isNew ? "New message" : "Conversation";

  const firstRun = threads !== null && sorted.length === 0 && (contacts.length === 0 || (status ? status.ownerHandlesConfigured === 0 || !status.enabled : false));

  const target: ComposerTarget | null = isNew ? { kind: "new" } : selId && panelHandle ? { kind: "handle", handle: isGroup ? selId : panelHandle, name, isGroup } : null;

  const onSent = (r: TextContactResult) => {
    if (isNew && (r.status === "awaiting_approval" || r.status === "sent" || r.status === "delivered" || r.status === "failed")) reloadThreads();
    onChanged();
  };

  return (
    <div className="grid h-full min-h-0 grid-cols-1 grid-rows-[minmax(0,1fr)] lg:grid-cols-[minmax(220px,280px)_minmax(0,1fr)_minmax(240px,300px)]">
      {/* list */}
      <section aria-label="Threads" className={cn("min-h-0 min-w-0 flex-col border-rule lg:flex lg:border-r", pane === "list" ? "flex" : "hidden")}>
        <PaneHeader title={`Threads${threads ? ` (${sorted.length})` : ""}`}>
          <Button size="sm" variant="secondary" icon={<Plus size={14} strokeWidth={1.5} aria-hidden />} onClick={() => onSelect({ id: "__new__", compose: true })}>
            New
          </Button>
        </PaneHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <PaneState loading={threadsLoading} error={threadsError} hasData={threads !== null} what="Threads" onRetry={reloadThreads} rows={6}>
            {firstRun ? (
              <FirstRun status={status} contacts={contacts.length} />
            ) : sorted.length === 0 ? (
              <EmptyRow title="No threads yet">Threads appear once JARVIS sees texts from listed contacts, or after you send one.</EmptyRow>
            ) : (
              <ul>
                {sorted.map((t) => (
                  <ThreadRow key={t.id} t={t} contact={byHandle.get(t.handleNorm) ?? null} selected={t.id === selId} onClick={() => onSelect({ id: t.id })} />
                ))}
              </ul>
            )}
          </PaneState>
        </div>
      </section>

      {/* conversation */}
      <section aria-label="Conversation" className={cn("min-h-0 min-w-0 flex-col lg:flex", pane === "conv" ? "flex" : "hidden")}>
        <PaneHeader title={title}>
          <Button size="sm" variant="ghost" iconOnly aria-label="Back to threads" className="lg:hidden" icon={<ArrowLeft size={16} strokeWidth={1.5} aria-hidden />} onClick={() => setPane("list")} />
          {selId && (
            <Button size="sm" variant="ghost" iconOnly aria-label="Contact settings" className="lg:hidden" icon={<UserRound size={16} strokeWidth={1.5} aria-hidden />} onClick={() => setPane("contact")} />
          )}
        </PaneHeader>
        {!selection ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <EmptyRow title="No thread selected">Pick a thread, or start a new message.</EmptyRow>
          </div>
        ) : isNew ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <EmptyRow title="New message">Type a name, phone number or email. The daemon resolves it (contacts first, then the address book) and asks for approval before sending.</EmptyRow>
          </div>
        ) : (
          <Timeline detail={d} loading={detail.loading} error={detail.error} reload={() => void detail.reload()} settings={settings} onChanged={() => void detail.reload()} onOpenQueue={onOpenQueue} />
        )}
        {target && <Composer key={isNew ? "new" : selId ?? ""} ref={composerRef} target={target} contacts={contacts} enabled={status?.enabled ?? false} readBack={settings?.readBack ?? null} onSent={(r) => { onSent(r); void detail.reload(); }} />}
      </section>

      {/* contact */}
      <aside aria-label="Contact" className={cn("min-h-0 min-w-0 flex-col border-rule lg:flex lg:border-l", pane === "contact" ? "flex" : "hidden")}>
        <PaneHeader title="Contact">
          <Button size="sm" variant="ghost" iconOnly aria-label="Back to conversation" className="lg:hidden" icon={<ArrowLeft size={16} strokeWidth={1.5} aria-hidden />} onClick={() => setPane("conv")} />
        </PaneHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {panelHandle ? (
            <ContactPanel handle={panelHandle} contact={panelContact} isGroup={isGroup} log={d?.log ?? []} settings={settings} onSaved={onChanged} />
          ) : (
            <EmptyRow title="No contact">Select a thread to see its contact policy.</EmptyRow>
          )}
        </div>
      </aside>
    </div>
  );
}

function ThreadRow({ t, contact, selected, onClick }: { t: IMessageThreadSummary; contact: IMessageContact | null; selected: boolean; onClick: () => void }) {
  const c = contact ?? t.contact;
  const name = t.isGroup ? `Group ${maskHandle(t.id)}` : contactLabel(c?.displayName, t.handleNorm);
  const preview = `${t.last.direction === "out" ? "You: " : ""}${t.last.text}`;
  return (
    <li className="border-b border-rule">
      <button
        type="button"
        onClick={onClick}
        aria-current={selected ? "true" : undefined}
        className={cn("relative flex w-full min-w-0 flex-col gap-1 px-3 py-2 text-left transition-state hover:bg-bg-1", selected && "bg-bg-1")}
      >
        {selected && <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-signal" />}
        <span className="flex w-full min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg">{name}</span>
          {t.unread > 0 && <span className="mono shrink-0 text-[11px] text-fg" aria-label={`${t.unread} unanswered`}>{t.unread}</span>}
          <time className="mono shrink-0 text-[11px] text-fg-3" dateTime={new Date(t.last.at).toISOString()}>
            {fmtTime(t.last.at)}
          </time>
        </span>
        <span className="block w-full min-w-0 truncate text-[13px] text-fg-2">{preview}</span>
        <span className="flex w-full min-w-0 flex-wrap items-center gap-2">
          {c ? <PolicyTag policy={c.policy} /> : <Tag tone="muted">NOT LISTED</Tag>}
          {c && <VoiceTag voice={c.voice} />}
          {t.pending > 0 && (
            <Tag tone="signal">
              {t.pending} PENDING
            </Tag>
          )}
          {t.last.status === "failed" && <Tag tone="fail">FAILED</Tag>}
        </span>
      </button>
    </li>
  );
}

function Timeline({
  detail,
  loading,
  error,
  reload,
  settings,
  onChanged,
  onOpenQueue,
}: {
  detail: IMessageThreadDetail | null;
  loading: boolean;
  error: unknown;
  reload: () => void;
  settings: IMessageSettings | null;
  onChanged: () => void;
  onOpenQueue: () => void;
}) {
  const items = useMemo(() => (detail ? buildTimeline(detail.messages, detail.log, { autoSendDelaySec: settings?.autoSendDelaySec }) : []), [detail, settings?.autoSendDelaySec]);
  const hasPending = items.some((i) => i.dueAt != null);
  const now = useNow(hasPending);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const lastId = useRef<string | null>(null);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const changedThread = lastId.current !== (detail?.id ?? null);
    lastId.current = detail?.id ?? null;
    if (changedThread || stick.current) el.scrollTop = el.scrollHeight;
  }, [items, detail?.id]);

  return (
    <div
      ref={scroller}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }}
      className="min-h-0 flex-1 overflow-y-auto"
    >
      <PaneState loading={loading} error={error} hasData={detail !== null} what="Thread" onRetry={reload} rows={5}>
        {detail?.messagesError && (
          <div className="flex min-w-0 items-start gap-3 border-b border-rule px-3 py-2">
            <Tag tone="default" className="shrink-0">
              LOG ONLY
            </Tag>
            <p className="min-w-0 flex-1 break-words text-[11px] text-fg-2">chat.db history unavailable: {detail.messagesError}. Showing the JARVIS log only.</p>
          </div>
        )}
        {items.length === 0 ? (
          <EmptyRow title="No messages">Nothing in chat.db or the log for this thread yet.</EmptyRow>
        ) : (
          <ol aria-label="Messages">
            {items.map((it) => (
              <MessageRow key={it.key} it={it} now={now} isGroup={detail?.isGroup ?? false} onChanged={onChanged} onOpenQueue={onOpenQueue} />
            ))}
          </ol>
        )}
      </PaneState>
    </div>
  );
}

function MessageRow({ it, now, isGroup, onChanged, onOpenQueue }: { it: TimelineItem; now: number; isGroup: boolean; onChanged: () => void; onOpenQueue: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const out = it.direction === "out";
  const failed = it.status === "failed";
  const cancellable = out && it.logId && (it.status === "pending" || it.status === "drafted");
  const showReason = it.reason && (failed || it.status === "denied" || it.status === "cancelled" || it.status === "ignored" || it.status === "drafted" || it.status === "pending");

  async function cancel() {
    if (!it.logId) return;
    setBusy(true);
    setErr(null);
    try {
      await imessageApi.cancelPending(it.logId);
      onChanged();
    } catch (e) {
      setErr(apiErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className={cn("min-w-0 border-b border-rule py-2 pr-3", out ? "pl-8 md:pl-16" : "pl-3", failed && "outline outline-1 -outline-offset-1 outline-signal")}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="label shrink-0 text-fg-3">{out ? "Out →" : "← In"}</span>
        {isGroup && !out && it.sender && <span className="mono min-w-0 truncate text-[11px] text-fg-3">{maskHandle(it.sender)}</span>}
        {it.at != null && (
          <time className="mono shrink-0 text-[11px] text-fg-3" dateTime={new Date(it.at).toISOString()} title={fmtDateTime(it.at)}>
            {fmtDateTime(it.at)}
          </time>
        )}
        {out && it.voice && <VoiceTag voice={it.voice} />}
        {it.dueAt != null && it.status === "pending" ? (
          <CountdownTag dueAt={it.dueAt} now={now} />
        ) : it.status ? (
          <LogStatusTag status={it.status} direction={it.direction} reason={it.reason} />
        ) : null}
        {it.status === "drafted" && (
          <button type="button" onClick={onOpenQueue} className="label text-fg-2 underline underline-offset-2 hover:text-fg">
            Review in queue
          </button>
        )}
        {cancellable && (
          <Button size="sm" variant="secondary" className="ml-auto" onClick={cancel} disabled={busy} aria-label={it.status === "pending" ? "Cancel auto-send" : "Cancel draft"}>
            Cancel
          </Button>
        )}
      </div>
      <p className={cn("mt-1 whitespace-pre-wrap break-words text-[13px]", it.status === "cancelled" || it.status === "denied" || it.status === "ignored" ? "text-fg-2" : "text-fg")}>{it.text || "—"}</p>
      {showReason && <p className="mono mt-1 break-words text-[11px] text-fg-2">Reason: {it.reason}</p>}
      {out && it.status === "unconfirmed" && <p className="mono mt-1 break-words text-[11px] text-fg">{UNCONFIRMED_HINT}</p>}
      {err && (
        <p role="alert" className="mono mt-1 break-words text-[11px] text-fg">
          <span className="text-signal">[FAILED] </span>
          {err}
        </p>
      )}
    </li>
  );
}

