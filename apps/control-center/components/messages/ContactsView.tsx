"use client";
// CONTACTS: who JARVIS may answer. Inline policy and voice, add form with the
// normalised handle shown, remove with confirm. Unlisted senders are ignored.
import { useMemo, useState } from "react";
import { MessageSquare } from "lucide-react";
import { apiErrorText, imessageApi, type IMessageContact, type IMessagePolicy, type IMessageSettings, type IMessageVoice } from "@/lib/api";
import { contactLabel, normalizeHandleInput } from "@/lib/imessage";
import { fmtDateTime } from "@/lib/format";
import { Button, Field, Input, Spinner, Table, Tag, type Column } from "@/components/primitives";
import { Flash, PaneHeader, PaneState, PolicySegmented, VoiceSegmented } from "./shared";

export function ContactsView({
  contacts,
  error,
  loading,
  settings,
  onChanged,
  onText,
}: {
  contacts: IMessageContact[] | null;
  error: unknown;
  loading: boolean;
  settings: IMessageSettings | null;
  onChanged: () => void;
  onText: (handle: string) => void;
}) {
  const [name, setName] = useState("");
  const [raw, setRaw] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const check = useMemo(() => normalizeHandleInput(raw), [raw]);
  const exists = check.ok && (contacts ?? []).some((c) => c.handleNorm === check.handle);
  const sorted = useMemo(() => [...(contacts ?? [])].sort((a, b) => contactLabel(a.displayName, a.handleNorm).localeCompare(contactLabel(b.displayName, b.handleNorm))), [contacts]);

  async function add() {
    setTouched(true);
    if (!check.ok) return;
    setBusy("add");
    setMsg(null);
    try {
      const c = await imessageApi.saveContact(check.handle, { displayName: name.trim() || null, policy: settings?.defaultPolicy === "ignore" || !settings ? "draft" : settings.defaultPolicy, voice: settings?.defaultVoice ?? "owner" });
      setMsg({ ok: true, text: `${exists ? "Updated" : "Added"} ${contactLabel(c.displayName, c.handleNorm)} (${c.handleNorm}) as ${c.policy.toUpperCase()}.` });
      setName("");
      setRaw("");
      setTouched(false);
      onChanged();
    } catch (e) {
      setMsg({ ok: false, text: apiErrorText(e) });
    } finally {
      setBusy(null);
    }
  }

  async function patch(c: IMessageContact, p: { policy?: IMessagePolicy; voice?: IMessageVoice }) {
    setBusy(c.handleNorm);
    setMsg(null);
    try {
      await imessageApi.saveContact(c.handleNorm, p);
      onChanged();
    } catch (e) {
      setMsg({ ok: false, text: `${contactLabel(c.displayName, c.handleNorm)}: ${apiErrorText(e)}` });
    } finally {
      setBusy(null);
    }
  }

  async function remove(c: IMessageContact) {
    setBusy(c.handleNorm);
    setMsg(null);
    try {
      await imessageApi.removeContact(c.handleNorm);
      setConfirm(null);
      setMsg({ ok: true, text: `Removed ${contactLabel(c.displayName, c.handleNorm)}. Their texts are now ignored.` });
      onChanged();
    } catch (e) {
      setMsg({ ok: false, text: apiErrorText(e) });
    } finally {
      setBusy(null);
    }
  }

  const columns: Column<IMessageContact>[] = [
    {
      key: "name",
      header: "Contact",
      render: (c) => (
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-fg">{c.displayName || "—"}</span>
          <span className="mono truncate text-[11px] text-fg-3">{c.handleNorm}</span>
        </span>
      ),
    },
    { key: "policy", header: "Policy", width: "220px", render: (c) => <PolicySegmented size="sm" label={`Policy for ${contactLabel(c.displayName, c.handleNorm)}`} value={c.policy} onChange={(v) => void patch(c, { policy: v })} /> },
    { key: "voice", header: "Voice", width: "180px", render: (c) => <VoiceSegmented size="sm" label={`Voice for ${contactLabel(c.displayName, c.handleNorm)}`} value={c.voice} onChange={(v) => void patch(c, { voice: v })} /> },
    { key: "group", header: "Groups", width: "80px", render: (c) => <Tag tone={c.allowGroup ? "default" : "muted"}>{c.allowGroup ? "YES" : "NO"}</Tag> },
    { key: "updated", header: "Updated", width: "120px", mono: true, render: (c) => fmtDateTime(c.updatedAt) },
    {
      key: "actions",
      header: <span className="sr-only">Actions</span>,
      width: "200px",
      align: "right",
      render: (c) =>
        confirm === c.handleNorm ? (
          <span className="inline-flex items-center gap-1">
            <Button size="sm" variant="danger" onClick={() => void remove(c)} disabled={busy !== null} autoFocus>
              Confirm remove
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>
              Keep
            </Button>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1">
            {busy === c.handleNorm && <Spinner label="Saving" />}
            <Button size="sm" variant="ghost" iconOnly aria-label={`Text ${contactLabel(c.displayName, c.handleNorm)}`} icon={<MessageSquare size={14} strokeWidth={1.5} aria-hidden />} onClick={() => onText(c.handleNorm)} />
            <Button size="sm" variant="ghost" onClick={() => setConfirm(c.handleNorm)} disabled={busy !== null} aria-label={`Remove ${contactLabel(c.displayName, c.handleNorm)}`}>
              Remove
            </Button>
          </span>
        ),
    },
  ];

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PaneHeader title={`Contacts${contacts ? ` (${contacts.length})` : ""}`} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="border-b border-rule px-3 py-3">
          <p className="text-[13px] text-fg">
            <span className="font-medium">Anyone not listed here is ignored.</span>{" "}
            {settings?.allowUnknown ? (
              <span className="text-fg-2">Exception: unknown senders are currently allowed in Settings and get the default policy ({settings.defaultPolicy}).</span>
            ) : (
              <span className="text-fg-2">JARVIS never reads replies to, or texts back, people who are not on this list.</span>
            )}
          </p>
        </div>

        <form
          aria-label="Add contact"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
          className="flex min-w-0 flex-wrap items-start gap-3 border-b border-rule px-3 py-3"
        >
          <Field label="Name" className="w-full sm:w-[200px]">
            {(p) => <Input {...p} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="Pepper Potts" autoComplete="off" />}
          </Field>
          <Field
            label="Phone or email"
            className="w-full sm:w-[260px]"
            error={touched && raw && !check.ok ? check.error : undefined}
            hint={check.ok ? `Stored as ${check.handle}${check.kind === "shortcode" ? " (short code)" : ""}${exists ? " · already listed: will update the name" : ""}` : "e.g. (555) 123-4567 or name@icloud.com"}
          >
            {(p) => <Input {...p} value={raw} onChange={(e) => setRaw(e.target.value)} onBlur={() => setTouched(true)} placeholder="(555) 123-4567" autoComplete="off" spellCheck={false} />}
          </Field>
          <div className="flex flex-col gap-1">
            <span className="label invisible" aria-hidden>
              Add
            </span>
            <Button type="submit" variant="primary" disabled={!check.ok || busy !== null} icon={busy === "add" ? <Spinner label="Adding" /> : undefined}>
              {exists ? "Update" : "Add contact"}
            </Button>
          </div>
          <p className="basis-full text-[11px] text-fg-3">New contacts start as {settings?.defaultPolicy && settings.defaultPolicy !== "ignore" ? settings.defaultPolicy.toUpperCase() : "DRAFT"} (replies wait for your approval). Change it in the table.</p>
        </form>

        <Flash msg={msg} />

        <PaneState loading={loading} error={error} hasData={contacts !== null} what="Contacts" onRetry={onChanged} rows={5}>
          <Table
            caption="iMessage contacts"
            columns={columns}
            rows={sorted}
            rowKey={(c) => c.handleNorm}
            className="[&_table]:min-w-[900px]"
            empty={<span>No contacts yet. Add someone above; until then every sender is ignored.</span>}
          />
        </PaneState>
      </div>
    </div>
  );
}
