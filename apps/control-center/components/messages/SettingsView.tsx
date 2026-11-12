"use client";
// SETTINGS: every field of PUT /api/imessage/settings with its default.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { apiErrorText, imessageApi, type IMessagePolicy, type IMessageReadBack, type IMessageSettings, type IMessageSettingsPatch, type IMessageSettingsResponse, type IMessageVoice } from "@/lib/api";
import { fmtDefault, normalizeHandleInput, settingDefault } from "@/lib/imessage";
import { Button, Field, Input, Label, Spinner, Tabs, Tag, Textarea, Toggle } from "@/components/primitives";
import { Flash, PaneHeader, PaneState, PolicySegmented, VoiceSegmented } from "./shared";

type Form = {
  defaultPolicy: IMessagePolicy;
  defaultVoice: IMessageVoice;
  allowGroups: boolean;
  allowUnknown: boolean;
  allowShortCodes: boolean;
  ownQuiet: boolean;
  quietStart: string;
  quietEnd: string;
  perContactPerHour: string;
  globalPerHour: string;
  draftsPerContactPerHour: string;
  draftsGlobalPerHour: string;
  minGapSec: string;
  contextMessages: string;
  autoSendDelaySec: string;
  readBack: IMessageReadBack;
  ownerHandles: string;
  styleProfile: string;
};

const NUM: Record<"perContactPerHour" | "globalPerHour" | "draftsPerContactPerHour" | "draftsGlobalPerHour" | "minGapSec" | "contextMessages" | "autoSendDelaySec", [number, number]> = {
  perContactPerHour: [0, 1000],
  globalPerHour: [0, 10000],
  draftsPerContactPerHour: [0, 1000],
  draftsGlobalPerHour: [0, 10000],
  minGapSec: [0, 86400],
  contextMessages: [0, 200],
  autoSendDelaySec: [0, 3600],
};

function toForm(s: IMessageSettings): Form {
  return {
    defaultPolicy: s.defaultPolicy,
    defaultVoice: s.defaultVoice,
    allowGroups: s.allowGroups,
    allowUnknown: s.allowUnknown,
    allowShortCodes: s.allowShortCodes,
    ownQuiet: s.quietHours.source === "imessage",
    quietStart: s.quietHours.start,
    quietEnd: s.quietHours.end,
    perContactPerHour: String(s.rate.perContactPerHour),
    globalPerHour: String(s.rate.globalPerHour),
    draftsPerContactPerHour: String(s.modelCalls.perContactPerHour),
    draftsGlobalPerHour: String(s.modelCalls.globalPerHour),
    minGapSec: String(s.minGapSec),
    contextMessages: String(s.contextMessages),
    autoSendDelaySec: String(s.autoSendDelaySec),
    readBack: s.readBack,
    ownerHandles: s.ownerHandles.join("\n"),
    styleProfile: s.styleProfile,
  };
}

function numErr(v: string, [min, max]: [number, number]): string | undefined {
  if (!/^\d+$/.test(v.trim())) return "Whole number required.";
  const n = Number(v);
  return n < min || n > max ? `Between ${min} and ${max}.` : undefined;
}

const HHMM = /^([01]?\d|2[0-3]):[0-5]\d$/;

export function SettingsView({
  data,
  error,
  loading,
  onSaved,
  onRetry,
}: {
  data: IMessageSettingsResponse | null;
  error: unknown;
  loading: boolean;
  onSaved: (r: IMessageSettingsResponse) => void;
  onRetry: () => void;
}) {
  const [f, setF] = useState<Form | null>(data ? toForm(data.settings) : null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const base = useMemo(() => (data ? toForm(data.settings) : null), [data]);
  const dirty = !!f && !!base && JSON.stringify(f) !== JSON.stringify(base);

  // Take server updates unless the owner has unsaved edits.
  useEffect(() => {
    if (base && (!f || !dirty)) setF(base);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base]);

  const errors = useMemo(() => {
    const e: Partial<Record<keyof Form, string>> = {};
    if (!f) return e;
    for (const k of Object.keys(NUM) as (keyof typeof NUM)[]) {
      const m = numErr(f[k], NUM[k]);
      if (m) e[k] = m;
    }
    if (f.ownQuiet) {
      if (!HHMM.test(f.quietStart)) e.quietStart = "Use HH:MM.";
      if (!HHMM.test(f.quietEnd)) e.quietEnd = "Use HH:MM.";
    }
    const bad = splitHandles(f.ownerHandles).find((h) => !normalizeHandleInput(h, { allowShortCode: false }).ok);
    if (bad) e.ownerHandles = `"${bad}" is not a phone number or email.`;
    if (splitHandles(f.ownerHandles).length > 20) e.ownerHandles = "At most 20 handles.";
    if (f.styleProfile.length > 4000) e.styleProfile = "At most 4000 characters.";
    return e;
  }, [f]);
  const valid = Object.keys(errors).length === 0;

  if (!f || !data || !base) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <PaneHeader title="Settings" />
        <div className="min-h-0 flex-1 overflow-y-auto">
          <PaneState loading={loading} error={error} hasData={false} what="Settings" onRetry={onRetry} rows={8}>
            {null}
          </PaneState>
        </div>
      </div>
    );
  }

  const def = (k: string) => `Default: ${fmtDefault(settingDefault(data.defaults, k))}`;
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((p) => (p ? { ...p, [k]: v } : p));
  const s = data.settings;
  const ownerEmpty = s.ownerHandles.length === 0 && !s.pairedOwner;

  async function save() {
    if (!f || !base || !valid) return;
    const p: IMessageSettingsPatch = {};
    if (f.defaultPolicy !== base.defaultPolicy) p.defaultPolicy = f.defaultPolicy;
    if (f.defaultVoice !== base.defaultVoice) p.defaultVoice = f.defaultVoice;
    if (f.allowGroups !== base.allowGroups) p.allowGroups = f.allowGroups;
    if (f.allowUnknown !== base.allowUnknown) p.allowUnknown = f.allowUnknown;
    if (f.allowShortCodes !== base.allowShortCodes) p.allowShortCodes = f.allowShortCodes;
    if (f.ownQuiet !== base.ownQuiet || (f.ownQuiet && (f.quietStart !== base.quietStart || f.quietEnd !== base.quietEnd)))
      p.quietHours = f.ownQuiet ? { start: f.quietStart, end: f.quietEnd } : null;
    if (f.perContactPerHour !== base.perContactPerHour || f.globalPerHour !== base.globalPerHour)
      p.rate = {
        ...(f.perContactPerHour !== base.perContactPerHour ? { perContactPerHour: Number(f.perContactPerHour) } : {}),
        ...(f.globalPerHour !== base.globalPerHour ? { globalPerHour: Number(f.globalPerHour) } : {}),
      };
    if (f.draftsPerContactPerHour !== base.draftsPerContactPerHour || f.draftsGlobalPerHour !== base.draftsGlobalPerHour)
      p.modelCalls = {
        ...(f.draftsPerContactPerHour !== base.draftsPerContactPerHour ? { perContactPerHour: Number(f.draftsPerContactPerHour) } : {}),
        ...(f.draftsGlobalPerHour !== base.draftsGlobalPerHour ? { globalPerHour: Number(f.draftsGlobalPerHour) } : {}),
      };
    if (f.minGapSec !== base.minGapSec) p.minGapSec = Number(f.minGapSec);
    if (f.contextMessages !== base.contextMessages) p.contextMessages = Number(f.contextMessages);
    if (f.autoSendDelaySec !== base.autoSendDelaySec) p.autoSendDelaySec = Number(f.autoSendDelaySec);
    if (f.readBack !== base.readBack) p.readBack = f.readBack;
    if (f.ownerHandles !== base.ownerHandles) p.ownerHandles = splitHandles(f.ownerHandles);
    if (f.styleProfile !== base.styleProfile) p.styleProfile = f.styleProfile;
    setBusy(true);
    setMsg(null);
    try {
      const r = await imessageApi.saveSettings(p);
      setF(toForm(r.settings));
      onSaved(r);
      setMsg({ ok: true, text: `Saved ${Object.keys(p).length} setting${Object.keys(p).length === 1 ? "" : "s"}.` });
    } catch (e) {
      setMsg({ ok: false, text: apiErrorText(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PaneHeader title="Settings">
        {dirty && <Tag tone="strong">UNSAVED</Tag>}
        <Button size="sm" variant="ghost" onClick={() => setF(base)} disabled={!dirty || busy}>
          Reset
        </Button>
        <Button size="sm" variant="primary" onClick={save} disabled={!dirty || !valid || busy} icon={busy ? <Spinner label="Saving" /> : undefined}>
          Save
        </Button>
      </PaneHeader>
      <Flash msg={msg} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {ownerEmpty && (
          <div role="alert" className="flex min-w-0 items-start gap-3 border-b border-rule px-3 py-3 outline outline-1 -outline-offset-1 outline-signal">
            <Tag tone="fail" className="shrink-0">
              NO OWNER HANDLES
            </Tag>
            <p className="min-w-0 flex-1 break-words text-[13px] text-fg">
              Nobody has iMessage command authority, and the one-time allowlist migration waits until an owner handle is set. Add your own number or Apple ID below, or set it in Connectors → Channels → iMessage.
            </p>
          </div>
        )}

        <Section title="Who gets answered">
          <Setting label="Default policy" hint={`For allowed unknown senders. ${def("defaultPolicy")}`}>
            <PolicySegmented label="Default policy" value={f.defaultPolicy} onChange={(v) => set("defaultPolicy", v)} />
          </Setting>
          <Setting label="Default voice" hint={`Voice for new contacts. ${def("defaultVoice")}`}>
            <VoiceSegmented label="Default voice" value={f.defaultVoice} onChange={(v) => set("defaultVoice", v)} />
          </Setting>
          <Setting label="Allow groups" hint={`Group replies also need the contact's own group switch. ${def("allowGroups")}`}>
            <Toggle checked={f.allowGroups} onChange={(v) => set("allowGroups", v)} label="Allow groups" stateText />
          </Setting>
          <Setting label="Allow unknown senders" hint={`Off: anyone not in Contacts is ignored. ${def("allowUnknown")}`}>
            <Toggle checked={f.allowUnknown} onChange={(v) => set("allowUnknown", v)} label="Allow unknown senders" stateText />
          </Setting>
          <Setting label="Allow short codes" hint={`3–6 digit senders (banks, 2FA). ${def("allowShortCodes")}`}>
            <Toggle checked={f.allowShortCodes} onChange={(v) => set("allowShortCodes", v)} label="Allow short codes" stateText />
          </Setting>
        </Section>

        <Section title="Timing and limits">
          <Setting
            label="Quiet hours"
            hint={`During quiet hours auto replies become drafts. Now: ${s.quietHours.start}–${s.quietHours.end} from ${s.quietHours.source === "imessage" ? "iMessage" : "Pulse"}${s.quietHours.timezone ? ` (${s.quietHours.timezone})` : ""}. ${def("quietHours")}`}
          >
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <Toggle checked={f.ownQuiet} onChange={(v) => set("ownQuiet", v)} label="Use iMessage quiet hours instead of Pulse" showLabel />
              {f.ownQuiet && (
                <>
                  <Field label="Start" error={errors.quietStart} className="w-[120px]">
                    {(p) => <Input {...p} type="time" value={f.quietStart} onChange={(e) => set("quietStart", e.target.value)} />}
                  </Field>
                  <Field label="End" error={errors.quietEnd} className="w-[120px]">
                    {(p) => <Input {...p} type="time" value={f.quietEnd} onChange={(e) => set("quietEnd", e.target.value)} />}
                  </Field>
                </>
              )}
            </div>
          </Setting>
          <NumSetting label="Per contact per hour" k="perContactPerHour" f={f} set={set} errors={errors} hint={`Rate limit; over it, auto replies become drafts. ${def("rate.perContactPerHour")}`} />
          <NumSetting label="Global per hour" k="globalPerHour" f={f} set={set} errors={errors} hint={def("rate.globalPerHour")} />
          <NumSetting label="Drafts per contact per hour" k="draftsPerContactPerHour" f={f} set={set} errors={errors} hint={`Model calls; over it, new messages from that contact are logged ignored (no reply, no notification). ${def("modelCalls.perContactPerHour")}`} />
          <NumSetting label="Drafts per hour (all)" k="draftsGlobalPerHour" f={f} set={set} errors={errors} hint={def("modelCalls.globalPerHour")} />
          <NumSetting label="Minimum gap (s)" k="minGapSec" f={f} set={set} errors={errors} hint={`Seconds between auto replies to one contact. ${def("minGapSec")}`} />
          <NumSetting label="Auto-send delay (s)" k="autoSendDelaySec" f={f} set={set} errors={errors} hint={`Time to cancel an auto reply before it goes. ${def("autoSendDelaySec")}`} />
          <NumSetting label="Context messages" k="contextMessages" f={f} set={set} errors={errors} hint={`Thread messages the responder reads. ${def("contextMessages")}`} />
        </Section>

        <Section title="Owner">
          <Setting label="Read-back" hint={`When your own texts need approval: always, only when the recipient match is not exact, or never. ${def("readBack")}`}>
            <Tabs
              variant="segmented"
              ariaLabel="Read-back mode"
              value={f.readBack}
              onChange={(v) => set("readBack", v)}
              options={[
                { value: "always", label: "Always" },
                { value: "ambiguous", label: "Ambiguous" },
                { value: "never", label: "Never" },
              ]}
            />
          </Setting>
          <Setting label="Paired owner" hint="Read-only here. Change it in Connectors → Channels → iMessage (“Your own number / Apple ID”).">
            <p className="mono break-words py-1 text-[13px] text-fg" aria-label="Paired owner handle">{s.pairedOwner ?? "none"}</p>
          </Setting>
          <Setting label="Extra owner handles" hint={`One per line. These and the paired owner are the only handles that can command JARVIS by iMessage. ${def("ownerHandles")}`} error={errors.ownerHandles} htmlFor="im-owner">
            <Textarea id="im-owner" rows={3} value={f.ownerHandles} onChange={(e) => set("ownerHandles", e.target.value)} aria-invalid={errors.ownerHandles ? true : undefined} placeholder={"+15551234567\nme@icloud.com"} spellCheck={false} />
          </Setting>
        </Section>

        <Section title="Style profile">
          <div className="flex min-w-0 flex-col gap-2 px-3 py-3">
            <Label htmlFor="im-style">How you text</Label>
            <p className="text-[13px] text-fg-2">
              Sent to the responder with every reply it writes, so replies sound like you: tone, length, punctuation, emoji, sign-offs, things you never say. Per-contact style overrides are added on top. {def("styleProfile")}.
            </p>
            <Textarea
              id="im-style"
              rows={12}
              value={f.styleProfile}
              onChange={(e) => set("styleProfile", e.target.value)}
              maxLength={4000}
              aria-invalid={errors.styleProfile ? true : undefined}
              aria-describedby="im-style-count"
              placeholder={"Short, lowercase, no emoji. Never more than two sentences.\nSay \"sounds good\" rather than \"okay\"."}
              className="min-h-48 resize-y"
            />
            <p id="im-style-count" className="mono text-[11px] text-fg-3">
              {f.styleProfile.length}/4000
            </p>
          </div>
        </Section>

        <p className="px-3 py-3 text-[11px] text-fg-3">The kill switch lives in the status strip at the top of this screen.</p>
      </div>
    </div>
  );
}

function splitHandles(s: string): string[] {
  return s
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-b border-rule">
      <h3 className="label border-b border-rule bg-bg-1 px-3 py-2 text-fg-2">{title}</h3>
      <div className="flex flex-col">{children}</div>
    </section>
  );
}

function Setting({ label, hint, error, htmlFor, children }: { label: string; hint?: string; error?: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-2 border-b border-rule px-3 py-3 last:border-b-0 md:grid-cols-[220px_minmax(0,1fr)] md:gap-4">
      <div className="min-w-0">
        <Label htmlFor={htmlFor}>{label}</Label>
        {hint && <p className="mt-1 break-words text-[11px] text-fg-3">{hint}</p>}
      </div>
      <div className="min-w-0">
        {children}
        {error && (
          <p className="mono mt-1 text-[11px] text-fg">
            <span className="text-signal">FAILED </span>
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

function NumSetting({
  label,
  k,
  f,
  set,
  errors,
  hint,
}: {
  label: string;
  k: keyof typeof NUM;
  f: Form;
  set: <K extends keyof Form>(k: K, v: Form[K]) => void;
  errors: Partial<Record<keyof Form, string>>;
  hint?: string;
}) {
  const id = `im-${k}`;
  return (
    <Setting label={label} hint={hint} error={errors[k]} htmlFor={id}>
      <Input id={id} type="number" inputMode="numeric" min={NUM[k][0]} max={NUM[k][1]} step={1} value={f[k]} onChange={(e) => set(k, e.target.value)} aria-invalid={errors[k] ? true : undefined} className="w-[140px]" />
    </Setting>
  );
}
