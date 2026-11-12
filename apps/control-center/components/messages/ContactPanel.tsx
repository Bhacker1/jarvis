"use client";
// Per-contact policy panel (THREADS right pane): policy, voice, groups, notes,
// style overrides, rate usage this hour, save / remove.
import { useEffect, useId, useState } from "react";
import { apiErrorText, imessageApi, type IMessageContact, type IMessageLogEntry, type IMessagePolicy, type IMessageSettings, type IMessageVoice } from "@/lib/api";
import { maskHandle, rateUsage } from "@/lib/imessage";
import { Button, Field, Input, Label, Spinner, Tag, Textarea, Toggle } from "@/components/primitives";
import { Flash, PolicySegmented, VoiceSegmented } from "./shared";

type Draft = { displayName: string; policy: IMessagePolicy; voice: IMessageVoice; allowGroup: boolean; notes: string; styleOverrides: string };

function toDraft(c: IMessageContact | null, s: IMessageSettings | null): Draft {
  return {
    displayName: c?.displayName ?? "",
    policy: c?.policy ?? "draft",
    voice: c?.voice ?? s?.defaultVoice ?? "owner",
    allowGroup: c?.allowGroup ?? false,
    notes: c?.notes ?? "",
    styleOverrides: c?.styleOverrides ?? "",
  };
}

export function ContactPanel({
  handle,
  contact,
  isGroup,
  log,
  settings,
  onSaved,
}: {
  handle: string;
  contact: IMessageContact | null;
  isGroup: boolean;
  log: IMessageLogEntry[];
  settings: IMessageSettings | null;
  onSaved: () => void;
}) {
  const ids = useId();
  const [d, setD] = useState<Draft>(() => toDraft(contact, settings));
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // Reset the form when switching contact or after the server copy changes.
  useEffect(() => {
    setD(toDraft(contact, settings));
    setConfirmRemove(false);
    setMsg(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handle, contact?.updatedAt]);
  useEffect(() => setNow(Date.now()), [log]);

  const used = rateUsage(log, handle, now);
  const limit = settings?.rate.perContactPerHour ?? null;
  const dirty = JSON.stringify(d) !== JSON.stringify(toDraft(contact, settings));
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((p) => ({ ...p, [k]: v }));

  async function save() {
    setBusy("save");
    setMsg(null);
    try {
      await imessageApi.saveContact(handle, {
        displayName: d.displayName.trim() || null,
        policy: d.policy,
        voice: d.voice,
        allowGroup: d.allowGroup,
        notes: d.notes.trim() || null,
        styleOverrides: d.styleOverrides.trim() || null,
      });
      setMsg({ ok: true, text: contact ? "Saved." : "Added as a contact." });
      onSaved();
    } catch (e) {
      setMsg({ ok: false, text: apiErrorText(e) });
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setBusy("remove");
    setMsg(null);
    try {
      await imessageApi.removeContact(handle);
      setConfirmRemove(false);
      setMsg({ ok: true, text: "Removed. This sender is now ignored." });
      onSaved();
    } catch (e) {
      setMsg({ ok: false, text: apiErrorText(e) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex min-w-0 flex-col">
      <div className="border-b border-rule px-3 py-3">
        <p className="truncate text-[15px] font-semibold text-fg">{contact?.displayName || maskHandle(handle)}</p>
        <p className="mono truncate text-[11px] text-fg-3">{maskHandle(handle)}</p>
        {isGroup && <p className="mt-1 text-[11px] text-fg-2">Group thread. Shown: its last participant. Group replies need “Allow groups” in Settings and here.</p>}
        {!contact && (
          <p className="mt-2 text-[13px] text-fg-2">
            <Tag tone="muted">NOT A CONTACT</Tag> Not listed, so texts from this sender are ignored{settings?.allowUnknown ? " (unless unknown senders are allowed in Settings)" : ""}. Save to add.
          </p>
        )}
      </div>

      <div className="flex min-w-0 flex-col gap-4 px-3 py-3">
        <Field label="Display name">
          {(p) => <Input {...p} value={d.displayName} maxLength={120} onChange={(e) => set("displayName", e.target.value)} placeholder="Name" />}
        </Field>
        <div className="flex min-w-0 flex-col gap-1">
          <Label id={`${ids}-pol`}>Policy</Label>
          <PolicySegmented label="Reply policy" value={d.policy} onChange={(v) => set("policy", v)} />
          <p className="text-[11px] text-fg-3">Auto sends after the delay · Draft waits for approval · Ignore does nothing.</p>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <Label>Voice</Label>
          <VoiceSegmented label="Reply voice" value={d.voice} onChange={(v) => set("voice", v)} />
        </div>
        <div className="flex min-w-0 items-center justify-between gap-3">
          <Label>Allow group replies</Label>
          <Toggle checked={d.allowGroup} onChange={(v) => set("allowGroup", v)} label="Allow group replies for this contact" stateText />
        </div>
        <Field label="Notes (private)" hint="Never shown to the other person.">
          {(p) => <Textarea {...p} rows={3} maxLength={4000} value={d.notes} onChange={(e) => set("notes", e.target.value)} />}
        </Field>
        <Field label="Style overrides" hint="Added to the style profile for this contact only.">
          {(p) => <Textarea {...p} rows={3} maxLength={2000} value={d.styleOverrides} onChange={(e) => set("styleOverrides", e.target.value)} />}
        </Field>
        <div className="flex min-w-0 items-baseline justify-between gap-3 border-t border-rule pt-3">
          <Label>Rate this hour</Label>
          <span className={limit != null && used >= limit ? "mono text-[13px] text-fg" : "mono text-[13px] text-fg-2"}>
            {used}
            {limit != null ? ` / ${limit}` : ""}
            {limit != null && used >= limit ? " · auto replies become drafts" : ""}
          </span>
        </div>
      </div>

      <Flash msg={msg} />

      <div className="flex min-w-0 flex-wrap items-center gap-2 border-t border-rule px-3 py-3">
        <Button variant="primary" onClick={save} disabled={busy !== null || (!dirty && !!contact)} icon={busy === "save" ? <Spinner label="Saving" /> : undefined}>
          {contact ? "Save" : "Add contact"}
        </Button>
        {contact &&
          (confirmRemove ? (
            <>
              <Button variant="danger" onClick={remove} disabled={busy !== null} autoFocus>
                Confirm remove
              </Button>
              <Button variant="ghost" onClick={() => setConfirmRemove(false)}>
                Keep
              </Button>
            </>
          ) : (
            <Button variant="ghost" onClick={() => setConfirmRemove(true)} disabled={busy !== null}>
              Remove
            </Button>
          ))}
      </div>
    </div>
  );
}
