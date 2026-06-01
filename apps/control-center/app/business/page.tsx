"use client";
import { useEffect, useState } from "react";
import { Plus, Mail, Trash2, Pencil, Check, X, Sparkles } from "lucide-react";
import { DEAL_STAGES, type Contact, type Deal, type DealStage, type GoogleStatus } from "@jarvis/shared";
import { api } from "@/lib/api";
import { Card, PageTitle, Button, Input, Textarea, Select, Label, Empty } from "@/components/ui";

const STAGE_LABEL: Record<DealStage, string> = {
  lead: "Lead",
  contacted: "Contacted",
  proposal: "Proposal",
  won: "Won",
  lost: "Lost",
};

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
    <div className="mx-auto max-w-5xl">
      <PageTitle title="Business" subtitle="CRM, pipeline, and client outreach." />
      <Pipeline deals={deals} onChange={load} />
      <div className="mt-6 grid gap-6 lg:grid-cols-2">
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

  return (
    <Card>
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-400">Pipeline</h2>
        <div className="flex gap-2">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="New deal…" className="h-8 w-44" />
          <Button size="sm" onClick={add} disabled={busy}>
            <Plus size={14} />
          </Button>
        </div>
      </div>
      {err && <div className="mb-2 rounded-lg bg-red-500/10 px-3 py-1.5 text-xs text-red-300">{err}</div>}
      <div className="flex gap-3 overflow-x-auto pb-2">
        {DEAL_STAGES.map((stage) => {
          const items = deals.filter((d) => d.stage === stage);
          return (
            <div key={stage} className="min-w-[150px] flex-1">
              <div className="mb-2 flex items-center justify-between text-xs text-zinc-400">
                <span>{STAGE_LABEL[stage]}</span>
                <span className="text-zinc-600">{items.length}</span>
              </div>
              <div className="flex flex-col gap-2">
                {items.map((d) => (
                  <div key={d.id} className="rounded-xl border border-white/10 bg-black/20 p-2.5">
                    <div className="flex items-start justify-between gap-1">
                      <div className="text-sm text-zinc-100">{d.title}</div>
                      <button
                        onClick={() => api.deleteDeal(d.id).then(onChange).catch(() => {})}
                        className="shrink-0 text-zinc-600 hover:text-red-400"
                        title="Delete deal"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                    {d.contactName && <div className="text-[11px] text-zinc-500">{d.contactName}</div>}
                    <Select
                      value={d.stage}
                      onChange={(e) => api.updateDeal(d.id, { stage: e.target.value }).then(onChange).catch(() => {})}
                      className="mt-2 h-7 py-0 text-xs"
                    >
                      {DEAL_STAGES.map((s) => (
                        <option key={s} value={s}>
                          {STAGE_LABEL[s]}
                        </option>
                      ))}
                    </Select>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </Card>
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
    <Card>
      <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-zinc-400">Contacts</h2>
      <div className="mb-2 grid grid-cols-3 gap-2">
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" />
        <Input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Email" />
        <div className="flex gap-2">
          <Input value={company} onChange={(e) => setCompany(e.target.value)} placeholder="Company" />
          <Button size="sm" onClick={add}>
            <Plus size={14} />
          </Button>
        </div>
      </div>
      {err && <div className="mb-2 rounded-lg bg-red-500/10 px-3 py-1.5 text-xs text-red-300">{err}</div>}
      {contacts.length === 0 ? (
        <Empty>No contacts yet.</Empty>
      ) : (
        <div className="flex flex-col gap-1.5">
          {contacts.map((c) => (
            <ContactRow key={c.id} c={c} onChange={onChange} />
          ))}
        </div>
      )}
    </Card>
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
      <div className="grid grid-cols-3 gap-1.5 rounded-lg bg-black/30 p-2">
        <Input value={name} onChange={(e) => setName(e.target.value)} className="h-7 py-0 text-xs" />
        <Input value={email} onChange={(e) => setEmail(e.target.value)} className="h-7 py-0 text-xs" />
        <div className="flex gap-1">
          <Input value={company} onChange={(e) => setCompany(e.target.value)} className="h-7 py-0 text-xs" />
          <button onClick={save} className="text-emerald-400 hover:text-emerald-300" title="Save">
            <Check size={15} />
          </button>
          <button onClick={() => setEditing(false)} className="text-zinc-500 hover:text-zinc-300" title="Cancel">
            <X size={15} />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-center justify-between rounded-lg bg-black/20 px-3 py-2 text-sm">
      <div className="min-w-0 truncate">
        <span className="text-zinc-100">{c.name}</span>
        {c.company && <span className="ml-2 text-xs text-zinc-500">{c.company}</span>}
        {c.email && <span className="ml-2 text-xs text-zinc-600">{c.email}</span>}
      </div>
      <div className="flex shrink-0 gap-2">
        <button onClick={() => setEditing(true)} className="text-zinc-600 hover:text-zinc-300" title="Edit">
          <Pencil size={14} />
        </button>
        <button
          onClick={() => api.deleteContact(c.id).then(onChange).catch(() => {})}
          className="text-zinc-600 hover:text-red-400"
          title="Delete"
        >
          <Trash2 size={14} />
        </button>
      </div>
    </div>
  );
}

function EmailComposer({ google, contacts }: { google: GoogleStatus | null; contacts: Contact[] }) {
  const [to, setTo] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  async function draft() {
    setBusy(true);
    setMsg("");
    try {
      const r = await api.draftEmail(to, subject, body);
      setMsg(`✅ Draft created in Gmail (id ${r.draftId.slice(0, 10)}…). Review & send from Gmail.`);
    } catch (e) {
      setMsg(`⚠️ ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-zinc-400">
        <Mail size={15} /> Draft email
      </h2>
      {!google?.connected && (
        <div className="mb-3 flex items-center gap-2 rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
          <Sparkles size={13} /> Connect Google in Settings to create Gmail drafts.
        </div>
      )}
      <div className="flex flex-col gap-2">
        <div>
          <Label>To</Label>
          <Input value={to} onChange={(e) => setTo(e.target.value)} placeholder="client@example.com" list="contacts" />
          <datalist id="contacts">
            {contacts
              .filter((c) => c.email)
              .map((c) => (
                <option key={c.id} value={c.email!}>
                  {c.name}
                </option>
              ))}
          </datalist>
        </div>
        <Input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Subject" />
        <Textarea rows={4} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Message…" />
        <Button onClick={draft} disabled={busy || !to || !subject || !body}>
          Create draft
        </Button>
        {msg && <div className="text-xs text-zinc-400">{msg}</div>}
      </div>
    </Card>
  );
}
