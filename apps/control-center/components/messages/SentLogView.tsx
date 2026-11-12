"use client";
// SENT LOG: audit of /api/imessage/log with status and contact filters.
// Rows expand to the full text and reason.
import { Fragment, useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { IMESSAGE_LOG_STATUSES, imessageApi, type IMessageContact, type IMessageLogEntry, type IMessageLogStatus } from "@/lib/api";
import { contactLabel, maskHandle, VOICE_LABEL } from "@/lib/imessage";
import { fmtDateTime } from "@/lib/format";
import { Button, cn, Label, Select } from "@/components/primitives";
import { EmptyRow, LogStatusTag, PaneHeader, PaneState, useLoad } from "./shared";

const LIMIT = 300;

export function SentLogView({ contacts, rev, approvalCodes }: { contacts: IMessageContact[]; rev: number; approvalCodes: Map<string, string> }) {
  const [status, setStatus] = useState<IMessageLogStatus | "">("");
  const [direction, setDirection] = useState<"" | "in" | "out">("");
  const [handle, setHandle] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const log = useLoad(() => imessageApi.log({ status: status ? [status] : undefined, handle: handle || undefined, limit: LIMIT }), [status, handle, rev]);
  const byHandle = useMemo(() => new Map(contacts.map((c) => [c.handleNorm, c])), [contacts]);
  const rows = useMemo(() => (log.data ?? []).filter((e) => !direction || e.direction === direction), [log.data, direction]);

  const who = (e: IMessageLogEntry) => {
    const c = byHandle.get(e.handleNorm);
    return contactLabel(c?.displayName, e.handleNorm);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PaneHeader title={`Sent log${log.data ? ` (${rows.length}${log.data.length >= LIMIT ? "+" : ""})` : ""}`}>
        <Button size="sm" variant="ghost" onClick={() => void log.reload()}>
          Refresh
        </Button>
      </PaneHeader>
      <div className="flex min-w-0 shrink-0 flex-wrap items-end gap-3 border-b border-rule px-3 py-2">
        <div className="flex w-[160px] min-w-0 flex-col gap-1">
          <Label htmlFor="log-status">Status</Label>
          <Select id="log-status" value={status} onChange={(e) => setStatus(e.target.value as IMessageLogStatus | "")}>
            <option value="">All statuses</option>
            {IMESSAGE_LOG_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </Select>
        </div>
        <div className="flex w-[120px] min-w-0 flex-col gap-1">
          <Label htmlFor="log-dir">Direction</Label>
          <Select id="log-dir" value={direction} onChange={(e) => setDirection(e.target.value as "" | "in" | "out")}>
            <option value="">Both</option>
            <option value="out">Outbound</option>
            <option value="in">Inbound</option>
          </Select>
        </div>
        <div className="flex w-[220px] min-w-0 flex-col gap-1">
          <Label htmlFor="log-contact">Contact</Label>
          <Select id="log-contact" value={handle} onChange={(e) => setHandle(e.target.value)}>
            <option value="">All contacts</option>
            {contacts.map((c) => (
              <option key={c.handleNorm} value={c.handleNorm}>
                {contactLabel(c.displayName, c.handleNorm)} {c.displayName ? maskHandle(c.handleNorm) : ""}
              </option>
            ))}
          </Select>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <PaneState loading={log.loading} error={log.error} hasData={log.data !== null} what="Log" onRetry={() => void log.reload()} rows={8}>
          {rows.length === 0 ? (
            <EmptyRow title="No entries">Nothing matches these filters.</EmptyRow>
          ) : (
            <table className="w-full min-w-[760px] table-fixed border-collapse text-[13px]">
              <caption className="sr-only">iMessage audit log, newest first</caption>
              <colgroup>
                <col style={{ width: "28px" }} />
                <col style={{ width: "120px" }} />
                <col style={{ width: "52px" }} />
                <col style={{ width: "140px" }} />
                <col />
                <col style={{ width: "120px" }} />
                <col style={{ width: "92px" }} />
                <col style={{ width: "104px" }} />
              </colgroup>
              <thead className="sticky top-0 z-[1] bg-bg">
                <tr className="border-b border-rule-strong">
                  {["", "Time", "Dir", "Contact", "Text", "Status", "Voice", "Approval"].map((h, i) => (
                    <th key={i} scope="col" className="label h-8 px-3 text-left font-normal text-fg-3">
                      {h ? h : <span className="sr-only">Expand</span>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((e) => {
                  const isOpen = open === e.id;
                  const failed = e.status === "failed";
                  return (
                    <Fragment key={e.id}>
                      <tr className={cn("h-10 border-b border-rule transition-state hover:bg-bg-1", isOpen && "bg-bg-1", failed && "outline outline-1 -outline-offset-1 outline-signal")}>
                        <td className="px-1 align-middle">
                          <Button
                            size="sm"
                            variant="ghost"
                            iconOnly
                            aria-expanded={isOpen}
                            aria-controls={`log-detail-${e.id}`}
                            aria-label={`${isOpen ? "Collapse" : "Expand"} entry from ${fmtDateTime(e.at)}`}
                            icon={isOpen ? <ChevronDown size={14} strokeWidth={1.5} aria-hidden /> : <ChevronRight size={14} strokeWidth={1.5} aria-hidden />}
                            onClick={() => setOpen(isOpen ? null : e.id)}
                          />
                        </td>
                        <td className="mono truncate px-3 text-[11px] text-fg-2">{fmtDateTime(e.at)}</td>
                        <td className="label truncate px-3 text-fg-3">{e.direction === "out" ? "Out" : "In"}</td>
                        <td className="truncate px-3 text-fg">{who(e)}</td>
                        <td className="truncate px-3 text-fg-2">{e.text}</td>
                        <td className="truncate px-3">
                          <LogStatusTag status={e.status} direction={e.direction} reason={e.reason} />
                        </td>
                        <td className="label truncate px-3 text-fg-3">{e.voice ? VOICE_LABEL[e.voice] : "—"}</td>
                        <td className="mono truncate px-3 text-[11px] text-fg-3" title={e.approvalId ?? undefined}>
                          {e.approvalId ? approvalCodes.get(e.approvalId) ?? e.approvalId.slice(0, 8) : "—"}
                        </td>
                      </tr>
                      {isOpen && (
                        <tr id={`log-detail-${e.id}`} className="border-b border-rule bg-bg-1">
                          <td />
                          <td colSpan={7} className="px-3 py-3">
                            <p className="whitespace-pre-wrap break-words text-[13px] text-fg">{e.text || "—"}</p>
                            <dl className="mono mt-2 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-[11px]">
                              <dt className="text-fg-3">reason</dt>
                              <dd className="break-words text-fg-2">{e.reason ?? "—"}</dd>
                              <dt className="text-fg-3">handle</dt>
                              <dd className="break-words text-fg-2">{maskHandle(e.handleNorm)}</dd>
                              {e.chatGuid && (
                                <>
                                  <dt className="text-fg-3">chat</dt>
                                  <dd className="break-words text-fg-2">{maskHandle(e.chatGuid)}</dd>
                                </>
                              )}
                              <dt className="text-fg-3">approval</dt>
                              <dd className="break-all text-fg-2">{e.approvalId ? `${approvalCodes.get(e.approvalId) ? `${approvalCodes.get(e.approvalId)} · ` : ""}${e.approvalId}` : "—"}</dd>
                              <dt className="text-fg-3">log id</dt>
                              <dd className="break-all text-fg-2">{e.id}</dd>
                            </dl>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
        </PaneState>
      </div>
    </div>
  );
}
