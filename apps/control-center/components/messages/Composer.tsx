"use client";
// Owner-initiated text through POST /api/imessage/send. The daemon resolves the
// recipient and asks for approval per policy; the recipient is shown before sending.
import { forwardRef, useId, useMemo, useState, type KeyboardEvent } from "react";
import { Send } from "lucide-react";
import { apiErrorText, imessageApi, type IMessageContact, type TextContactResult } from "@/lib/api";
import { contactLabel, maskHandle } from "@/lib/imessage";
import { Button, cn, Input, Kbd, Label, Spinner, Tag, Textarea } from "@/components/primitives";

export type ComposerTarget =
  | { kind: "handle"; handle: string; name: string | null; isGroup?: boolean }
  | { kind: "new" };

const MAX = 5000;

export const Composer = forwardRef<HTMLTextAreaElement, {
  target: ComposerTarget;
  contacts: IMessageContact[];
  enabled: boolean;
  readBack: string | null;
  onSent: (r: TextContactResult) => void;
}>(function Composer({ target, contacts, enabled, readBack, onSent }, ref) {
  const ids = useId();
  const [who, setWho] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TextContactResult | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const matches = useMemo(() => {
    if (target.kind !== "new") return [];
    const q = who.trim().toLowerCase();
    if (!q) return [];
    const exact = contacts.filter((c) => (c.displayName ?? "").toLowerCase() === q || c.handleNorm === q);
    if (exact.length) return exact;
    return contacts.filter((c) => (c.displayName ?? "").toLowerCase().startsWith(q) || c.handleNorm.includes(q)).slice(0, 5);
  }, [contacts, target.kind, who]);

  const group = target.kind === "handle" && target.isGroup;
  const recipient =
    target.kind === "handle" && group
      ? `Group ${maskHandle(target.handle)} (needs “Allow groups”)`
      : target.kind === "handle"
      ? `${contactLabel(target.name, target.handle)}${target.name ? ` (${maskHandle(target.handle)})` : ""}`
      : matches.length === 1
        ? `${contactLabel(matches[0].displayName, matches[0].handleNorm)} (${maskHandle(matches[0].handleNorm)})`
        : who.trim()
          ? `"${who.trim()}" (resolved by the daemon)`
          : null;
  const canSend = enabled && !busy && text.trim().length > 0 && text.length <= MAX && (target.kind === "handle" || who.trim().length > 0);

  async function send() {
    if (!canSend) return;
    setBusy(true);
    setErr(null);
    setResult(null);
    try {
      const body =
        target.kind === "handle"
          ? group
            ? { chatGuid: target.handle, text: text.trim() }
            : { handle: target.handle, text: text.trim() }
          : matches.length === 1
            ? { handle: matches[0].handleNorm, text: text.trim() }
            : { who: who.trim(), text: text.trim() };
      const r = await imessageApi.send(body);
      setResult(r);
      if (r.status === "awaiting_approval" || r.status === "sent" || r.status === "delivered") setText("");
      onSent(r);
    } catch (e) {
      setErr(apiErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <form
      aria-label="Send a text"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
      className="max-h-[60%] shrink-0 overflow-y-auto border-t border-rule"
    >
      {target.kind === "new" && (
        <div className="flex min-w-0 flex-col gap-1 border-b border-rule px-3 py-2">
          <Label htmlFor={`${ids}-who`}>To</Label>
          <Input
            id={`${ids}-who`}
            value={who}
            onChange={(e) => {
              setWho(e.target.value);
              setResult(null);
            }}
            placeholder="Name, phone number or email"
            autoComplete="off"
            spellCheck={false}
          />
          {matches.length > 1 && (
            <ul aria-label="Matching contacts" className="flex min-w-0 flex-wrap gap-2">
              {matches.map((c) => (
                <li key={c.handleNorm}>
                  <button type="button" onClick={() => setWho(c.displayName || c.handleNorm)} className="label border border-rule-strong px-2 py-0.5 text-fg-2 hover:bg-bg-1 hover:text-fg">
                    {contactLabel(c.displayName, c.handleNorm)} {maskHandle(c.handleNorm)}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="flex min-w-0 flex-wrap items-center gap-2 px-3 pt-2">
        <span className="label shrink-0 text-fg-3">Recipient</span>
        <span className="mono min-w-0 flex-1 truncate text-[11px] text-fg" aria-live="polite">
          {recipient ?? "—"}
        </span>
        <span className="label shrink-0 text-fg-3" title="POST /send asks for approval when the text_contact send policy is ask, or by the read-back setting">
          via approval{readBack ? ` · read-back ${readBack}` : ""}
        </span>
      </div>

      <div className="flex min-w-0 items-end gap-2 px-3 py-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <label htmlFor={`${ids}-text`} className="sr-only">
            Message
          </label>
          <Textarea
            ref={ref}
            id={`${ids}-text`}
            rows={2}
            value={text}
            maxLength={MAX}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKey}
            placeholder={!enabled ? "iMessage is disabled (kill switch)" : group ? "Write to the group…" : "Write a text…"}
            className="max-h-40 min-h-16 resize-y"
          />
        </div>
        <Button type="submit" variant="primary" disabled={!canSend} icon={busy ? <Spinner label="Sending" /> : <Send size={16} strokeWidth={1.5} aria-hidden />} aria-label={recipient ? `Send to ${recipient}` : "Send"}>
          <span className="hidden sm:inline">Send</span>
        </Button>
      </div>
      <div className="flex min-w-0 items-center gap-2 px-3 pb-2">
        <span className="label text-fg-3">
          <Kbd>⌘</Kbd> <Kbd>↵</Kbd> send
        </span>
        <span className={cn("label ml-auto", text.length > MAX - 200 ? "text-fg" : "text-fg-3")}>
          {text.length}/{MAX}
        </span>
      </div>

      {!enabled && (
        <p className="border-t border-rule px-3 py-1 text-[11px] text-fg-2">Sending is refused while the kill switch is engaged.</p>
      )}
      {err && (
        <p role="alert" className="mono px-3 py-2 text-[11px] text-fg outline outline-1 -outline-offset-1 outline-signal">
          <span className="text-signal">[FAILED] </span>
          {err}
        </p>
      )}
      {result && <SendResult r={result} onPick={(name) => setWho(name)} />}
    </form>
  );
});

function SendResult({ r, onPick }: { r: TextContactResult; onPick: (name: string) => void }) {
  switch (r.status) {
    case "awaiting_approval":
      return (
        <p role="status" className="flex min-w-0 flex-wrap items-center gap-2 border-t border-rule px-3 py-2 text-[13px] text-fg">
          <Tag tone="signal">WAITING FOR APPROVAL</Tag>
          <span className="min-w-0">
            To {r.recipient.name} ({r.recipient.maskedHandle}) · code <span className="mono">{r.code}</span> · approve it in Queue.
          </span>
        </p>
      );
    case "sent":
    case "delivered":
      return (
        <p role="status" className="flex min-w-0 flex-wrap items-center gap-2 border-t border-rule px-3 py-2 text-[13px] text-fg">
          <Tag tone="strong">{r.status.toUpperCase()}</Tag>
          <span className="min-w-0">
            To {r.recipient.name} ({r.recipient.maskedHandle})
          </span>
        </p>
      );
    case "failed":
      return (
        <p role="alert" className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-2 text-[13px] text-fg outline outline-1 -outline-offset-1 outline-signal">
          <Tag tone="fail">FAILED</Tag>
          <span className="min-w-0 break-words">
            To {r.recipient.name} ({r.recipient.maskedHandle}){r.error ? `: ${r.error}` : ""}
          </span>
        </p>
      );
    case "refused":
      return (
        <p role="alert" className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-2 text-[13px] text-fg outline outline-1 -outline-offset-1 outline-signal">
          <Tag tone="fail">REFUSED</Tag>
          <span className="min-w-0 break-words">{r.reason}</span>
        </p>
      );
    case "needs_disambiguation":
      return (
        <div role="status" className="border-t border-rule px-3 py-2">
          <p className="text-[13px] text-fg">{r.message || "More than one match. Pick one or type a fuller name."}</p>
          {r.choices.length > 0 && (
            <ul aria-label="Possible recipients" className="mt-1 flex min-w-0 flex-wrap gap-2">
              {r.choices.map((c) => (
                <li key={c.n}>
                  <button type="button" onClick={() => onPick(c.name)} className="label border border-rule-strong px-2 py-0.5 text-fg-2 hover:bg-bg-1 hover:text-fg">
                    {c.name} {c.maskedHandle}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      );
  }
}
