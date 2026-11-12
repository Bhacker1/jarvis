"use client";
import { useEffect, useState } from "react";
import { Plus, Mail, Trash2, Pencil, Check, X } from "lucide-react";
import { DEAL_STAGES, type Contact, type Deal, type DealStage, type GoogleStatus } from "@jarvis/shared";
import { api } from "@/lib/api";
import { PageTitle, Empty } from "@/components/ui";
import { Button, Field, Input, Textarea, Select, Label } from "@/components/primitives";

const STAGE_LABEL: Record<DealStage, string> = {
  lead: "Lead",
  contacted: "Contacted",
  proposal: "Proposal",
  won: "Won",
  lost: "Lost",
};

function FailBox({ children }: { children: React.ReactNode }) {
  return (
    <div role="alert" className="flex min-w-0 gap-3 border border-signal px-3 py-2 text-[13px] text-fg">
      <span className="label shrink-0 text-signal">[FAILED]</span>
      <span className="min-w-0 break-words">{children}</span>
    </div>
  );
}

function SectionHead({ id, children, action }: { id: string; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="mb-3 flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-rule pb-2">
      <Label as="h2" id={id} className="flex items-center gap-2 text-fg-2">
        {children}
      </Label>
      {action}
    </div>
  );
}

export default function BusinessPage() {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [deals, setDeals] = useState<Deal[]>([]);
  const [google, setGoogle] = useState<GoogleStatus | null>(null);

  const load = () => {
    api.contacts().then(setContacts).catch(() => {});
    api.deals().then(setDeals).catch(() => {});
    api.googleStatus().then(setGoogle).catch(() => {});
  };
  useEffect(() => load(), []);

  return (
    <div className="mx-auto max-w-5xl min-w-0">
      <PageTitle title="Business" subtitle="CRM, pipeline, and client outreach." />
      <Pipeline deals={deals} onChange={load} />
      <div className="mt-10 grid min-w-0 gap-10 lg:grid-cols-2">
        <Contacts contacts={contacts} onChange={load} />
        <EmailComposer google={google} contacts={contacts} />
      </div>
    </div>
  );
}

function Pipeline({ deals, onChange }: { deals: Deal[]; onChange: () => void }) {
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function add() {
    if (!title.trim()) return;
    setBusy(true);
    setErr("");
    try {
      await api.createDeal({ title: title.trim(), stage: "lead" });
      setTitle("");
      onChange();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const ordered = DEAL_STAGES.flatMap((stage) => deals.filter((d) => d.stage === stage));

  return (
    <section aria-labelledby="pipeline-heading" className="min-w-0">
      <SectionHead
        id="pipeline-heading"
        action={
          <form
            className="flex min-w-0 gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              add();
            }}
          >
            <label htmlFor="new-deal" className="sr-only">
              New deal title
            </label>
            <Input id="new-deal" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="New deal…" className="w-44" />
            <Button
              type="submit"
              variant="primary"
              iconOnly
              aria-label="Add deal"
              disabled={busy}
              icon={<Plus size={16} strokeWidth={1.5} aria-hidden />}
            />
          </form>
        }
      >
        Pipeline
      </SectionHead>
      {err && (
        <div className="mb-3">
          <FailBox>{err}</FailBox>
        </div>
      )}

      {/* stage counts */}
      <dl className="mb-4 grid min-w-0 grid-cols-5 border border-rule">
        {DEAL_STAGES.map((stage) => (
          <div key={stage} className="min-w-0 border-r border-rule px-3 py-2 last:border-r-0">
            <dt className="label truncate text-fg-3">{STAGE_LABEL[stage]}</dt>
            <dd className="mono text-[20px] leading-[1.35] text-fg">{deals.filter((d) => d.stage === stage).length}</dd>
          </div>
        ))}
      </dl>

      {ordered.length === 0 ? (
        <Empty>No deals yet.</Empty>
      ) : (
        <div className="min-w-0 overflow-x-auto">
          <table className="w-full min-w-[520px] table-fixed border-collapse text-[13px]">
            <colgroup>
              <col />
              <col style={{ width: "28%" }} />
              <col style={{ width: "140px" }} />
              <col style={{ width: "40px" }} />
            </colgroup>
            <thead>
              <tr className="border-b border-rule-strong">
                <th scope="col" className="label h-8 px-3 text-left font-normal text-fg-3">Deal</th>
                <th scope="col" className="label h-8 px-3 text-left font-normal text-fg-3">Contact</th>
                <th scope="col" className="label h-8 px-3 text-left font-normal text-fg-3">Stage</th>
                <th scope="col" className="label h-8 px-1 text-left font-normal text-fg-3">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {ordered.map((d) => (
                <tr key={d.id} className="h-10 border-b border-rule transition-state hover:bg-bg-1">
                  <td className="truncate px-3 text-fg" title={d.title}>
                    {d.title}
                  </td>
                  <td className="truncate px-3 text-fg-2">{d.contactName ?? "—"}</td>
                  <td className="px-3">
                    <Select
                      aria-label={`Stage for ${d.title}`}
                      value={d.stage}
                      onChange={(e) => api.updateDeal(d.id, { stage: e.target.value }).then(onChange).catch(() => {})}
                      className="h-7"
                    >
                      {DEAL_STAGES.map((s) => (
                        <option key={s} value={s}>
                          {STAGE_LABEL[s]}
                        </option>
                      ))}
                    </Select>
                  </td>
                  <td className="px-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      aria-label={`Delete deal ${d.title}`}
                      title="Delete deal"
                      icon={<Trash2 size={14} strokeWidth={1.5} aria-hidden />}
                      onClick={() => api.deleteDeal(d.id).then(onChange).catch(() => {})}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Contacts({ contacts, onChange }: { contacts: Contact[]; onChange: () => void }) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [company, setCompany] = useState("");
  const [err, setErr] = useState("");

  async function add() {
    if (!name.trim()) return;
    setErr("");
    try {
      await api.createContact({ name: name.trim(), email: email.trim() || undefined, company: company.trim() || undefined });
      setName("");
      setEmail("");
      setCompany("");
      onChange();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  return (
    <section aria-labelledby="contacts-heading" className="min-w-0">
      <SectionHead id="contacts-heading">Contacts</SectionHead>
      <form
        className="mb-3 grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <Input aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" />
        <Input aria-label="Email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Email" />
        <Input aria-label="Company" value={company} onChange={(e) => setCompany(e.target.value)} placeholder="Company" />
        <Button type="submit" variant="secondary" iconOnly aria-label="Add contact" icon={<Plus size={16} strokeWidth={1.5} aria-hidden />} />
      </form>
      {err && (
        <div className="mb-3">
          <FailBox>{err}</FailBox>
        </div>
      )}
      {contacts.length === 0 ? (
        <Empty>No contacts yet.</Empty>
      ) : (
        <ul className="min-w-0 border-t border-rule">
          {contacts.map((c) => (
            <ContactRow key={c.id} c={c} onChange={onChange} />
          ))}
        </ul>
      )}
    </section>
  );
}

function ContactRow({ c, onChange }: { c: Contact; onChange: () => void }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(c.name);
  const [email, setEmail] = useState(c.email ?? "");
  const [company, setCompany] = useState(c.company ?? "");

  async function save() {
    await api.updateContact(c.id, { name: name.trim(), email, company }).catch(() => {});
    setEditing(false);
    onChange();
  }

  if (editing) {
    return (
      <li className="grid min-w-0 grid-cols-1 gap-1.5 border-b border-rule bg-bg-1 px-3 py-2 sm:grid-cols-[1fr_1fr_1fr_auto]">
        <Input aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} className="h-7" />
        <Input aria-label="Email" value={email} onChange={(e) => setEmail(e.target.value)} className="h-7" />
        <Input aria-label="Company" value={company} onChange={(e) => setCompany(e.target.value)} className="h-7" />
        <div className="flex gap-1">
          <Button variant="primary" size="sm" iconOnly aria-label="Save contact" title="Save" onClick={save} icon={<Check size={14} strokeWidth={1.5} aria-hidden />} />
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            aria-label="Cancel editing"
            title="Cancel"
            onClick={() => setEditing(false)}
            icon={<X size={14} strokeWidth={1.5} aria-hidden />}
          />
        </div>
      </li>
    );
  }

  return (
    <li className="flex min-h-10 min-w-0 items-center justify-between gap-3 border-b border-rule px-3 py-1.5 transition-state hover:bg-bg-1">
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] text-fg">
          {c.name}
          {c.company && <span className="ml-2 text-fg-2">{c.company}</span>}
        </div>
        {c.email && <div className="mono truncate text-[11px] text-fg-3">{c.email}</div>}
      </div>
      <div className="flex shrink-0 gap-1">
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={`Edit ${c.name}`}
          title="Edit"
          onClick={() => setEditing(true)}
          icon={<Pencil size={14} strokeWidth={1.5} aria-hidden />}
        />
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={`Delete ${c.name}`}
          title="Delete"
          onClick={() => api.deleteContact(c.id).then(onChange).catch(() => {})}
          icon={<Trash2 size={14} strokeWidth={1.5} aria-hidden />}
        />
      </div>
    </li>
  );
}

function EmailComposer({ google, contacts }: { google: GoogleStatus | null; contacts: Contact[] }) {
  const [to, setTo] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  async function draft() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.draftEmail(to, subject, body);
      setMsg({ ok: true, text: `Draft created in Gmail (id ${r.draftId.slice(0, 10)}…). Review & send from Gmail.` });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="email-heading" className="min-w-0">
      <SectionHead id="email-heading">
        <Mail size={14} strokeWidth={1.5} aria-hidden /> Draft email
      </SectionHead>
      {!google?.connected && (
        <div className="mb-3 border-l-2 border-signal bg-bg-1 px-3 py-2 text-[13px] text-fg">
          <span className="label mr-2 text-signal">[NEEDS SETUP]</span>
          Connect Google in Settings to create Gmail drafts.
        </div>
      )}
      <form
        className="flex min-w-0 flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          draft();
        }}
      >
        <Field label="To">
          {(f) => (
            <>
              <Input {...f} value={to} onChange={(e) => setTo(e.target.value)} placeholder="client@example.com" list="contacts" />
              <datalist id="contacts">
                {contacts
                  .filter((c) => c.email)
                  .map((c) => (
                    <option key={c.id} value={c.email!}>
                      {c.name}
                    </option>
                  ))}
              </datalist>
            </>
          )}
        </Field>
        <Field label="Subject">{(f) => <Input {...f} value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Subject" />}</Field>
        <Field label="Message">
          {(f) => <Textarea {...f} rows={4} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Message…" />}
        </Field>
        <Button type="submit" variant="primary" disabled={busy || !to || !subject || !body}>
          Create draft
        </Button>
        {msg &&
          (msg.ok ? (
            <div role="status" className="mono text-[11px] text-fg-2">
              <span className="text-fg">[OK]</span> {msg.text}
            </div>
          ) : (
            <FailBox>{msg.text}</FailBox>
          ))}
      </form>
    </section>
  );
}
