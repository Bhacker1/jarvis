"use client";
// Mark II agent settings (Provider, Persona, Voice, Presence, Pulse, Calls, Shell
// allowlist, Approvals). Rendered as the SYSTEM › AGENT tab (app/settings/page.tsx, #agent).
import { useCallback, useEffect, useId, useState, type ReactNode } from "react";
import { FlaskConical, Check, Eye, EyeOff, Trash2, PhoneCall, Mic, RefreshCw } from "lucide-react";
import { MODEL_CATALOG, findModel, modelOptionLabel, type ProviderInfo, type PresenceStatus, type PresenceState, type PresenceTestResult, type PermissionState } from "@jarvis/shared";
import { api, DEFAULT_CALLS_SETTINGS, type Mk2Settings, type Mk2SettingsUpdate, type ProviderPreferred, type AgentEffort, type CallsSettings } from "@/lib/api";
import { presenceApi } from "@/lib/ears";
import { useGlobalEvents } from "@/lib/ws";
import { Button, Field, Input, Select, Label, Textarea, Tag, cn, type TagTone } from "@/components/primitives";
import { Toggle, AsyncButton, ErrorBox, LoadingRows, Segmented, useFlash } from "@/components/mk2";
import { ResultLine } from "@/app/system/SystemTabs";
import { VoiceSettingsCard } from "@/components/VoiceSettings";

const MODEL_PRESETS = MODEL_CATALOG.map((m) => ({ value: m.id, label: modelOptionLabel(m.id) }));
const EFFORTS: AgentEffort[] = ["low", "medium", "high", "xhigh", "max"];
const CHANNEL_OPTIONS = ["web", "macos-notify", "push", "telegram", "discord", "slack", "imessage", "email", "sms"];

export function Mk2SettingsSections() {
  const [s, setS] = useState<Mk2Settings | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [provider, setProvider] = useState<ProviderInfo | null>(null);
  const { flash, node: flashNode } = useFlash();

  const load = useCallback(async () => {
    try {
      const r = await api.mk2Settings();
      setS(r);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
    api.agentProvider().then(setProvider).catch(() => {});
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  /** PUT a partial update; merge the server's answer back. */
  const put = useCallback(
    async (patch: Mk2SettingsUpdate, msg = "Saved") => {
      const r = await api.updateMk2Settings(patch);
      setS((prev) => (r && typeof r === "object" && "agent" in r ? r : prev ? deepMerge(prev, patch) : prev));
      flash(msg);
      api.agentProvider().then(setProvider).catch(() => {});
    },
    [flash],
  );

  if (err && !s) return <ErrorBox onRetry={load}>Mark II settings unavailable: {err}</ErrorBox>;
  if (!s) return <LoadingRows n={3} h="h-28" />;

  return (
    <div className="flex min-w-0 flex-col gap-8">
      <div className="flex min-h-6 min-w-0 items-center justify-between gap-3">
        <span className="label text-fg-3">Mark II agent</span>
        {flashNode}
      </div>
      <ProviderCard s={s} provider={provider} put={put} onError={(m) => flash(m, "err")} />
      <PersonaCard s={s} put={put} onError={(m) => flash(m, "err")} />
      <VoiceSettingsCard s={s} put={put} onError={(m) => flash(m, "err")} />
      <PresenceCard onSaved={(m) => flash(m)} onError={(m) => flash(m, "err")} />
      <PulseCard s={s} put={put} onError={(m) => flash(m, "err")} />
      <CallsCard s={s} put={put} onError={(m) => flash(m, "err")} />
      <ShellCard s={s} put={put} onError={(m) => flash(m, "err")} />
      <ApprovalsCard s={s} put={put} onError={(m) => flash(m, "err")} />
    </div>
  );
}

type Put = (patch: Mk2SettingsUpdate, msg?: string) => Promise<void>;
type CardProps = { s: Mk2Settings; put: Put; onError: (m: string) => void };

function deepMerge(base: Mk2Settings, patch: Mk2SettingsUpdate): Mk2Settings {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object") out[k] = { ...(base[k] as object), ...(v as object) };
    else out[k] = v;
  }
  return out as Mk2Settings;
}

/** Ruled settings section: mono uppercase title on a 1px rule, optional right-side status. */
function Section({ title, right, children }: { title: string; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="min-w-0">
      <div className="mb-3 flex min-w-0 items-center justify-between gap-3 border-b border-rule pb-2">
        <h2 className="label min-w-0 truncate text-fg-2">{title}</h2>
        {right && <div className="flex shrink-0 items-center gap-2">{right}</div>}
      </div>
      {children}
    </section>
  );
}

// ---------------------------------------------------------------------------

function ProviderCard({ s, provider, put, onError }: CardProps & { provider: ProviderInfo | null }) {
  const [key, setKey] = useState("");
  const [show, setShow] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; detail: string; latencyMs?: number } | null>(null);
  const [model, setModel] = useState(s.agent.model);
  const [customModel, setCustomModel] = useState(!MODEL_PRESETS.some((m) => m.value === s.agent.model));
  const [fastModel, setFastModel] = useState(s.agent.fastModel);
  const [maxIter, setMaxIter] = useState(s.agent.maxIterations);
  useEffect(() => {
    setModel(s.agent.model);
    setFastModel(s.agent.fastModel);
    setMaxIter(s.agent.maxIterations);
  }, [s.agent.model, s.agent.fastModel, s.agent.maxIterations]);

  const a = s.anthropic;
  const dirtyAgent = model !== s.agent.model || fastModel !== s.agent.fastModel || maxIter !== s.agent.maxIterations;

  async function saveKey() {
    const k = key.trim();
    if (!k) return;
    await put({ anthropic: { apiKey: k } }, "API key stored");
    setKey("");
    setTest(null);
  }
  async function clearKey() {
    if (!confirm("Remove the stored Anthropic API key?")) return;
    await put({ anthropic: { apiKey: null } }, "API key removed");
  }
  async function runTest() {
    setTest(null);
    const r = await api.testAgentProvider();
    setTest(r);
  }

  const keyId = useId();
  return (
    <Section
      title="Model provider"
      right={
        provider && (
          <Tag tone={provider.ready ? "default" : "fail"} title={provider.detail ?? provider.reason}>
            {provider.ready ? `${provider.label} ready` : "not ready"}
          </Tag>
        )
      }
    >
      {provider && !provider.ready && (
        <p className="mb-3 border-l-2 border-signal bg-bg-1 px-3 py-2 text-[13px] text-fg">{provider.detail ?? "No provider is ready. Add an API key below or sign in to the Claude CLI."}</p>
      )}
      {provider?.ready && provider.detail && <p className="mb-3 text-[11px] text-fg-3">{provider.detail}</p>}

      <div className="mb-4 min-w-0">
        <Label as="div" className="mb-1">
          Preferred provider
        </Label>
        <Segmented<ProviderPreferred>
          value={s.provider.preferred}
          ariaLabel="Preferred provider"
          onChange={(v) => put({ provider: { preferred: v } }, `Provider: ${v}`).catch((e) => onError(e.message))}
          options={[
            { value: "auto", label: "Auto" },
            { value: "anthropic", label: "Anthropic API" },
            { value: "claude-cli", label: "Claude CLI" },
          ]}
        />
        <p className="mt-1 text-[11px] text-fg-3">Auto: API when a key is available, else your Claude Code subscription login.</p>
      </div>

      <div className="mb-4 min-w-0 border-y border-rule py-3">
        <div className="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-2">
          <Label htmlFor={keyId}>Anthropic API key</Label>
          {a.hasApiKey ? (
            <span className="flex min-w-0 flex-wrap items-center gap-2">
              <code className="mono text-[11px] text-fg">••••{a.apiKeyLast4 ?? "????"}</code>
              <Tag tone="muted">{a.apiKeySource === "env" ? "from ANTHROPIC_API_KEY" : "stored (encrypted)"}</Tag>
              {a.apiKeySource === "secret" && (
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  aria-label="Remove stored API key"
                  title="Remove key"
                  onClick={() => clearKey().catch((e) => onError(e.message))}
                  icon={<Trash2 size={14} strokeWidth={1.5} aria-hidden />}
                />
              )}
            </span>
          ) : (
            <Tag tone="muted">none stored</Tag>
          )}
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <Input
            id={keyId}
            type={show ? "text" : "password"}
            autoComplete="off"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder={a.hasApiKey ? "Paste a new key to replace" : "sk-ant-…"}
            onKeyDown={(e) => {
              if (e.key === "Enter") saveKey().catch((er) => onError(er.message));
            }}
          />
          <Button
            variant="ghost"
            iconOnly
            aria-label={show ? "Hide API key" : "Show API key"}
            aria-pressed={show}
            onClick={() => setShow((v) => !v)}
            icon={show ? <EyeOff size={16} strokeWidth={1.5} aria-hidden /> : <Eye size={16} strokeWidth={1.5} aria-hidden />}
          />
          <AsyncButton onClick={saveKey} disabled={!key.trim()} onError={onError}>
            Save key
          </AsyncButton>
          <AsyncButton variant="ghost" onClick={runTest} onError={onError} title="Run one tiny completion">
            <FlaskConical size={16} strokeWidth={1.5} aria-hidden /> Test
          </AsyncButton>
        </div>
        {test && (
          <ResultLine ok={test.ok} className="mt-2">
            {test.detail}
            {test.latencyMs != null ? ` · ${test.latencyMs} ms` : ""}
          </ResultLine>
        )}
        <p className="mt-2 text-[11px] text-fg-3">The key is write-only: it is encrypted at rest and never shown again.</p>
      </div>

      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <Field label="Model">
          {(p) =>
            customModel ? (
              <div className="flex min-w-0 items-center gap-2">
                <Input {...p} value={model} onChange={(e) => setModel(e.target.value)} placeholder="claude-…" className="mono" />
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setCustomModel(false);
                    setModel(MODEL_PRESETS[0].value);
                  }}
                >
                  Presets
                </Button>
              </div>
            ) : (
              <Select
                {...p}
                value={model}
                onChange={(e) => {
                  if (e.target.value === "__custom") setCustomModel(true);
                  else setModel(e.target.value);
                }}
              >
                {MODEL_PRESETS.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
                <option value="__custom">Custom…</option>
              </Select>
            )
          }
        </Field>
        <Field label="Fast model (memory, pulse triage, titles)">
          {(p) => (
            <Select {...p} value={fastModel} onChange={(e) => setFastModel(e.target.value)}>
              {/* A stored id that is not in the catalog stays selectable instead of being silently replaced. */}
              {!findModel(fastModel) && fastModel && <option value={fastModel}>{fastModel}</option>}
              {MODEL_PRESETS.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <div className="min-w-0">
          <Label as="div" className="mb-1">
            Effort
          </Label>
          {findModel(model)?.supportsEffort === false ? (
            <p className="text-[12px] text-fg-3">{findModel(model)?.label} has no effort setting. The stored value ({s.agent.effort}) applies again when you pick a model that has one.</p>
          ) : (
            <Segmented<AgentEffort>
              size="sm"
              ariaLabel="Effort"
              value={s.agent.effort}
              onChange={(v) => put({ agent: { effort: v } }, `Effort: ${v}`).catch((e) => onError(e.message))}
              options={EFFORTS.map((e) => ({ value: e, label: e }))}
            />
          )}
        </div>
        <Field label="Max tool iterations per turn">
          {(p) => <Input {...p} type="number" min={1} max={200} value={maxIter} onChange={(e) => setMaxIter(Number(e.target.value))} />}
        </Field>
      </div>
      <div className="mt-3 flex justify-end">
        <AsyncButton
          disabled={!dirtyAgent || !model.trim() || !fastModel.trim()}
          onClick={() => put({ agent: { model: model.trim(), fastModel: fastModel.trim(), maxIterations: Math.max(1, Math.min(200, Math.round(maxIter) || 40)) } }, "Model settings saved")}
          onError={onError}
        >
          Save model settings
        </AsyncButton>
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------------------

function PersonaCard({ s, put, onError }: CardProps) {
  const cur = s.persona.address;
  const mode: "sir" | "name" | "none" = cur === "sir" ? "sir" : cur === "" ? "none" : "name";
  const [name, setName] = useState(mode === "name" ? cur : "");
  useEffect(() => {
    if (cur !== "sir" && cur !== "") setName(cur);
  }, [cur]);
  return (
    <Section title="Persona">
      <Label as="div" className="mb-1">
        How JARVIS addresses you
      </Label>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Segmented<"sir" | "name" | "none">
          value={mode}
          ariaLabel="How JARVIS addresses you"
          onChange={(v) => {
            if (v === "sir") put({ persona: { address: "sir" } }, "Very good, sir.").catch((e) => onError(e.message));
            else if (v === "none") put({ persona: { address: "" } }, "Address cleared").catch((e) => onError(e.message));
            else if (name.trim()) put({ persona: { address: name.trim() } }).catch((e) => onError(e.message));
            else setName(" ");
          }}
          options={[
            { value: "sir", label: "sir" },
            { value: "name", label: "First name" },
            { value: "none", label: "No address" },
          ]}
        />
        {(mode === "name" || name === " ") && (
          <div className="flex min-w-0 items-center gap-2">
            <Input value={name.trim()} onChange={(e) => setName(e.target.value || " ")} placeholder="Your first name" aria-label="Your first name" className="w-44" maxLength={40} />
            <AsyncButton size="sm" disabled={!name.trim()} onClick={() => put({ persona: { address: name.trim() } }, `Noted, ${name.trim()}.`)} onError={onError}>
              Save
            </AsyncButton>
          </div>
        )}
      </div>
      <p className="mt-2 text-[11px] text-fg-3">Calm, precise, dry British wit. Reports outcomes before details; asks for approval in one line.</p>
    </Section>
  );
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

function PulseCard({ s, put, onError }: CardProps) {
  const [p, setP] = useState(s.pulse);
  useEffect(() => setP(s.pulse), [s.pulse]);
  const dirty = JSON.stringify(p) !== JSON.stringify(s.pulse);
  const hhmm = /^\d{2}:\d{2}$/;
  const notifyId = useId();
  return (
    <Section title="Pulse">
      <div className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-4">
        <Field label="Interval (min)">
          {(f) => <Input {...f} type="number" min={1} max={1440} value={p.intervalMin} onChange={(e) => setP({ ...p, intervalMin: Number(e.target.value) })} />}
        </Field>
        <Field label="Debounce (s)">
          {(f) => <Input {...f} type="number" min={0} max={600} value={p.debounceSec} onChange={(e) => setP({ ...p, debounceSec: Number(e.target.value) })} />}
        </Field>
        <Field label="Quiet from">
          {(f) => <Input {...f} type="time" value={p.quietStart} onChange={(e) => setP({ ...p, quietStart: e.target.value })} />}
        </Field>
        <Field label="Quiet until">
          {(f) => <Input {...f} type="time" value={p.quietEnd} onChange={(e) => setP({ ...p, quietEnd: e.target.value })} />}
        </Field>
      </div>
      <div className="mt-3 min-w-0">
        <Label as="div" id={notifyId} className="mb-1">
          Notify on
        </Label>
        <div role="group" aria-labelledby={notifyId} className="flex min-w-0 flex-wrap gap-1.5">
          {Array.from(new Set([...CHANNEL_OPTIONS, ...p.channels])).map((c) => {
            const on = p.channels.includes(c);
            return (
              <button
                key={c}
                type="button"
                aria-pressed={on}
                onClick={() => setP({ ...p, channels: on ? p.channels.filter((x) => x !== c) : [...p.channels, c] })}
                className={cn(
                  "label h-7 border px-2.5 transition-state",
                  on ? "border-fg bg-fg text-bg" : "border-rule-strong text-fg-3 hover:border-fg-3 hover:text-fg",
                )}
              >
                {c}
              </button>
            );
          })}
        </div>
      </div>
      <div className="mt-3 flex justify-end">
        <AsyncButton
          disabled={!dirty || !hhmm.test(p.quietStart) || !hhmm.test(p.quietEnd)}
          onClick={() =>
            put(
              {
                pulse: {
                  intervalMin: Math.max(1, Math.min(1440, Math.round(p.intervalMin) || 30)),
                  debounceSec: Math.max(0, Math.min(600, Math.round(p.debounceSec) || 0)),
                  quietStart: p.quietStart,
                  quietEnd: p.quietEnd,
                  channels: p.channels,
                },
              },
              "Pulse settings saved",
            )
          }
          onError={onError}
        >
          Save pulse settings
        </AsyncButton>
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------------------

function ShellCard({ s, put, onError }: CardProps) {
  const [text, setText] = useState(s.shell.allow.join("\n"));
  useEffect(() => setText(s.shell.allow.join("\n")), [s.shell.allow]);
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const bad = lines.filter((l) => {
    try {
      new RegExp(l);
      return false;
    } catch {
      return true;
    }
  });
  const dirty = lines.join("\n") !== s.shell.allow.join("\n");
  return (
    <Section title="Shell allowlist">
      <p className="mb-2 text-[13px] text-fg-2">
        One regular expression per line. A <code className="mono text-[11px] text-fg">run_command</code> whose command matches runs without asking; everything else needs approval.
      </p>
      <Textarea
        rows={Math.max(3, Math.min(10, lines.length + 1))}
        value={text}
        onChange={(e) => setText(e.target.value)}
        spellCheck={false}
        className="mono"
        aria-label="Shell allowlist"
        aria-invalid={bad.length > 0 ? true : undefined}
      />
      {bad.length > 0 && (
        <p role="alert" className="mt-1 text-[13px] text-fg">
          <span className="label mr-2 text-signal">[FAILED]</span>
          Invalid regex: <span className="mono text-[11px]">{bad.join(", ")}</span>
        </p>
      )}
      <div className="mt-2 flex justify-end">
        <AsyncButton disabled={!dirty || bad.length > 0} onClick={() => put({ shell: { allow: lines } }, "Allowlist saved")} onError={onError}>
          Save allowlist
        </AsyncButton>
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------------------

function ApprovalsCard({ s, put, onError }: CardProps) {
  const [t, setT] = useState(s.approvals.timeoutMin);
  useEffect(() => setT(s.approvals.timeoutMin), [s.approvals.timeoutMin]);
  return (
    <Section title="Approvals">
      <div className="flex min-w-0 items-end gap-3">
        <Field label="Timeout (minutes)" className="w-40">
          {(f) => <Input {...f} type="number" min={1} max={1440} value={t} onChange={(e) => setT(Number(e.target.value))} />}
        </Field>
        <AsyncButton disabled={t === s.approvals.timeoutMin || !(t >= 1)} onClick={() => put({ approvals: { timeoutMin: Math.max(1, Math.min(1440, Math.round(t))) } }, "Timeout saved")} onError={onError}>
          Save
        </AsyncButton>
      </div>
      <p className="mt-2 text-[11px] text-fg-3">
        A pending approval that is not decided in time is treated as declined. Decide from the JARVIS page, the dashboard, or any paired channel with <code className="mono text-fg-2">approve CODE</code>.
      </p>
    </Section>
  );
}

// ---------------------------------------------------------------------------

/** "Calls" — the free PWA backend. Twilio fields are preserved (accepted but unused here). */
function CallsCard({ s, put, onError }: CardProps) {
  const current: CallsSettings = { ...DEFAULT_CALLS_SETTINGS, ...(s.calls ?? {}) };
  const [c, setC] = useState<CallsSettings>(current);
  const [testMsg, setTestMsg] = useState<string | null>(null);
  const [testErr, setTestErr] = useState<string | null>(null);
  const key = JSON.stringify(s.calls ?? {});
  useEffect(() => {
    setC({ ...DEFAULT_CALLS_SETTINGS, ...(s.calls ?? {}) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const legacyDaemon = s.calls === undefined;
  const dirty = c.enabled !== current.enabled || c.maxMinutes !== current.maxMinutes || c.allowDuringQuiet !== current.allowDuringQuiet || c.onHighUrgency !== current.onHighUrgency;
  const minutesOk = Number.isFinite(c.maxMinutes) && c.maxMinutes >= 1 && c.maxMinutes <= 60;

  return (
    <Section title="Calls" right={<Tag tone={c.enabled ? "strong" : "muted"}>{c.enabled ? "on" : "off"}</Tag>}>
      <p className="mb-3 text-[13px] text-fg-2">
        JARVIS rings this app like a phone call: a push notification plus an in-app ring, then a live voice conversation. Free, carrier-free — it only needs the PWA installed with notifications allowed.
        {c.backend === "twilio" && <> Twilio is selected as the backend; its settings are kept but the PWA path is what this page controls.</>}
      </p>
      {legacyDaemon && (
        <p className="mb-3 border-l-2 border-signal bg-bg-1 px-3 py-2 text-[13px] text-fg">The running daemon has no Calls settings yet — restart it on a build that includes the calling channel.</p>
      )}

      <div className="flex min-w-0 flex-col border-t border-rule">
        <SettingRow label="Enable calls" hint="Allow JARVIS to call you at all.">
          <Toggle checked={c.enabled} onChange={(v) => setC({ ...c, enabled: v })} label="Enable calls" />
        </SettingRow>
        <SettingRow label="Pulse may call for urgent items" hint="High-urgency findings ring you instead of only notifying.">
          <Toggle checked={c.onHighUrgency} onChange={(v) => setC({ ...c, onHighUrgency: v })} label="Pulse may call for urgent items" disabled={!c.enabled} />
        </SettingRow>
        <SettingRow label="Allow during quiet hours" hint="Only high-urgency calls get through; everything else waits.">
          <Toggle checked={c.allowDuringQuiet} onChange={(v) => setC({ ...c, allowDuringQuiet: v })} label="Allow calls during quiet hours" disabled={!c.enabled} />
        </SettingRow>
        <SettingRow label="Max call length" hint="Minutes before JARVIS wraps up and hangs up.">
          <div className="w-24">
            <Input type="number" min={1} max={60} value={c.maxMinutes} onChange={(e) => setC({ ...c, maxMinutes: Number(e.target.value) })} aria-label="Max call minutes" aria-invalid={!minutesOk ? true : undefined} />
          </div>
        </SettingRow>
      </div>

      <div className="mt-4 flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <AsyncButton
            variant="ghost"
            size="sm"
            disabled={!c.enabled || dirty}
            title={dirty ? "Save first" : "Ring this device now"}
            onClick={async () => {
              setTestErr(null);
              setTestMsg(null);
              const r = await api.testCall();
              setTestMsg(`Ringing (${r.backend}) · call ${r.callId.slice(0, 8)}… — open the JARVIS page or tap the notification.`);
            }}
            onError={(m) => setTestErr(m)}
          >
            <PhoneCall size={14} strokeWidth={1.5} aria-hidden /> Test call
          </AsyncButton>
          {testMsg && <ResultLine ok>{testMsg}</ResultLine>}
          {testErr && <ResultLine ok={false}>{testErr}</ResultLine>}
        </div>
        <AsyncButton
          disabled={!dirty || !minutesOk}
          onClick={() =>
            put(
              {
                calls: {
                  enabled: c.enabled,
                  maxMinutes: Math.max(1, Math.min(60, Math.round(c.maxMinutes) || 5)),
                  allowDuringQuiet: c.allowDuringQuiet,
                  onHighUrgency: c.onHighUrgency,
                },
              },
              "Call settings saved",
            )
          }
          onError={onError}
        >
          Save call settings
        </AsyncButton>
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------------------

const PRESENCE_POLL_MS = 3000;

function permTone(p: PermissionState): TagTone {
  return p === "granted" ? "default" : p === "denied" || p === "restricted" ? "fail" : p === "undetermined" ? "strong" : "muted";
}

/**
 * "Presence" — wake word + ambient listening on the Mac (`/api/presence`): the Swift
 * helper (compiled on first use), Microphone + Speech Recognition permissions, wake
 * word, chime, barge-in behaviour, and a 3 s microphone test. Settings live in their
 * own route, so this card loads and saves independently of the Mark II settings blob.
 */
function PresenceCard({ onSaved, onError }: { onSaved: (m: string) => void; onError: (m: string) => void }) {
  const [st, setSt] = useState<PresenceStatus | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [wakeWord, setWakeWord] = useState("jarvis");
  const [test, setTest] = useState<PresenceTestResult | null>(null);
  const [testing, setTesting] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await presenceApi.status();
      setSt(r);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    if (st) setWakeWord(st.settings.wakeWord);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [st?.settings.wakeWord]);

  // Live state from the daemon (WS global "presence"), plus a light poll while the ears move.
  useGlobalEvents(["presence"], (e) => {
    const data = e.data as PresenceState | undefined;
    if (data && typeof data === "object" && "state" in data) setSt((prev) => (prev ? { ...prev, state: data, running: data.state !== "off" && data.state !== "error" ? true : prev.running } : prev));
  });
  const moving = !!st && (st.running || st.helper.compiling || st.state.state === "starting");
  useEffect(() => {
    if (!moving) return;
    const t = setInterval(load, PRESENCE_POLL_MS);
    return () => clearInterval(t);
  }, [moving, load]);

  async function save(patch: Parameters<typeof presenceApi.updateSettings>[0], msg: string) {
    try {
      const r = await presenceApi.updateSettings(patch);
      setSt(r);
      onSaved(msg);
    } catch (e) {
      onError((e as Error).message);
    }
  }

  async function runTest() {
    setTesting(true);
    setTest(null);
    try {
      setTest(await presenceApi.test());
      load();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setTesting(false);
    }
  }

  if (err && !st) return <ErrorBox onRetry={load}>Presence unavailable: {err}</ErrorBox>;
  if (!st) return <LoadingRows n={1} h="h-28" />;

  const s = st.settings;
  const state = st.state.state;
  const stateTone: TagTone =
    state === "error" ? "fail" : state === "capturing" || state === "thinking" || state === "speaking" ? "signal" : state === "listening" || state === "starting" ? "strong" : "muted";
  const wakeOk = /^[\p{L}\p{N}' -]{2,40}$/u.test(wakeWord.trim());
  const wakeDirty = wakeWord.trim() !== s.wakeWord;
  const levelPct = typeof st.level === "number" ? Math.min(100, Math.round(Math.sqrt(st.level) * 100)) : 0;

  return (
    <Section
      title="Presence"
      right={
        <>
          <Tag tone={stateTone} live={state === "listening" || state === "capturing"}>
            {st.supported ? (s.enabled ? state : "off") : "Mac only"}
          </Tag>
          <Button variant="ghost" size="sm" iconOnly onClick={load} title="Refresh" aria-label="Refresh presence status" icon={<RefreshCw size={14} strokeWidth={1.5} aria-hidden />} />
        </>
      }
    >
      <p className="mb-3 text-[13px] text-fg-2">
        Hands-free JARVIS on this Mac: say <span className="text-fg">“{s.wakeWord}”</span> and your request. Speech is recognised on-device where macOS supports it, a short chime confirms the wake word, and
        “stop” or “never mind” cancels. On the phone, use the ear button on the JARVIS page instead.
      </p>

      {!st.supported && <p className="mb-3 border-l-2 border-fg bg-bg-1 px-3 py-2 text-[13px] text-fg">This daemon runs on {st.platform}; ambient listening needs the Mac (or the Mac node).</p>}

      <div className="flex min-w-0 flex-col border-t border-rule">
        <SettingRow label="Listen on this Mac" hint="Opens the microphone and runs the wake-word helper whenever the daemon is up.">
          <Toggle checked={s.enabled} onChange={(v) => save({ enabled: v }, v ? "Listening on this Mac" : "Listening off")} label="Listen on this Mac" disabled={!st.supported} />
        </SettingRow>
        <SettingRow label="Wake word" hint='"jarvis" also matches common mis-hearings (jarvs, javis, charvis).'>
          <div className="flex items-center gap-2">
            <Input value={wakeWord} onChange={(e) => setWakeWord(e.target.value)} className="w-36" maxLength={40} aria-label="Wake word" aria-invalid={!wakeOk ? true : undefined} />
            <AsyncButton size="sm" disabled={!wakeDirty || !wakeOk} onClick={() => save({ wakeWord: wakeWord.trim().toLowerCase() }, `Wake word: ${wakeWord.trim()}`)} onError={onError}>
              Save
            </AsyncButton>
          </div>
        </SettingRow>
        <SettingRow label="Chime on wake" hint="A 120 ms tone confirms JARVIS heard its name.">
          <Toggle checked={s.chime} onChange={(v) => save({ chime: v }, v ? "Chime on" : "Chime off")} label="Chime on wake" />
        </SettingRow>
        <SettingRow label="Talking over JARVIS cancels the turn" hint="Barge-in always stops the speech; this also cancels the work in progress.">
          <Toggle checked={s.bargeInCancels} onChange={(v) => save({ bargeInCancels: v }, v ? "Barge-in cancels the turn" : "Barge-in only stops speech")} label="Barge-in cancels the turn" />
        </SettingRow>
      </div>

      {st.supported && (
        <div className="mt-4 min-w-0 text-[13px]">
          <dl className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
            <div className="flex items-center gap-2">
              <dt className="label text-fg-3">Helper</dt>
              <dd>
                <Tag
                  tone={st.helper.compiled ? "default" : st.helper.compiling ? "signal" : st.helper.swiftc ? "muted" : "fail"}
                  live={!st.helper.compiled && st.helper.compiling}
                  title={st.helper.binaryPath}
                >
                  {st.helper.compiled ? "compiled" : st.helper.compiling ? "compiling…" : st.helper.swiftc ? "compiles on first use" : "swiftc missing"}
                </Tag>
              </dd>
            </div>
            <div className="flex items-center gap-2">
              <dt className="label text-fg-3">Microphone</dt>
              <dd>
                <Tag tone={permTone(st.permissions.microphone)}>{st.permissions.microphone}</Tag>
              </dd>
            </div>
            <div className="flex items-center gap-2">
              <dt className="label text-fg-3">Speech Recognition</dt>
              <dd>
                <Tag tone={permTone(st.permissions.speech)}>{st.permissions.speech}</Tag>
              </dd>
            </div>
            {st.permissions.onDevice !== null && (
              <div className="flex items-center gap-2">
                <dt className="sr-only">Recognition</dt>
                <dd>
                  <Tag tone={st.permissions.onDevice ? "default" : "strong"}>{st.permissions.onDevice ? "on-device" : "server recognition"}</Tag>
                </dd>
              </div>
            )}
            {typeof st.level === "number" && st.running && (
              <div className="ml-auto flex items-center gap-2 text-fg-3" title="Microphone level (RMS)">
                <dt className="sr-only">Microphone level</dt>
                <dd className="flex items-center gap-1.5">
                  <Mic size={14} strokeWidth={1.5} aria-hidden />
                  <span role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={levelPct} className="inline-block h-1.5 w-20 overflow-hidden bg-rule">
                    <span className="block h-full bg-fg" style={{ width: `${levelPct}%` }} />
                  </span>
                </dd>
              </div>
            )}
          </dl>
          {(st.state.lastUtterance || st.state.heard) && (
            <div className="mt-2 break-words text-fg-2">
              {st.state.heard ? (
                <>
                  hearing: <span className="text-fg">“{st.state.heard}”</span>
                </>
              ) : (
                <>
                  last heard: <span className="text-fg">“{st.state.lastUtterance}”</span>
                </>
              )}
            </div>
          )}
          {st.error && (
            <ResultLine ok={false} className="mt-2">
              {st.error}
            </ResultLine>
          )}
          {st.instructions.length > 0 && (
            <ul className="mt-2 list-disc space-y-1 pl-4 text-fg-2">
              {st.instructions.map((i) => (
                <li key={i}>{i}</li>
              ))}
            </ul>
          )}
          <div className="mt-3 flex min-w-0 flex-wrap items-center gap-2">
            <AsyncButton variant="ghost" size="sm" onClick={runTest} disabled={testing} onError={onError} title='Speaks "Listening, sir." then samples the microphone for 3 seconds'>
              <FlaskConical size={14} strokeWidth={1.5} aria-hidden /> {testing ? "Listening for 3 s…" : "Test microphone"}
            </AsyncButton>
            {test && (
              <ResultLine ok={test.ok}>
                {test.detail}
                {test.spoke ? "" : " (could not speak the test line)"}
              </ResultLine>
            )}
          </div>
          <p className="mt-2 text-[11px] text-fg-3">
            The helper is a small Swift program compiled from <code className="mono">presence/helper/jarvis-ears.swift</code> into the JARVIS data folder; macOS asks for Microphone and Speech Recognition access on
            first start. The microphone is paused whenever JARVIS speaks so it never hears itself — only a clearly louder voice interrupts it.
          </p>
        </div>
      )}
    </Section>
  );
}

function SettingRow({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 items-center justify-between gap-4 border-b border-rule py-2.5">
      <div className="min-w-0">
        <div className="text-[13px] text-fg">{label}</div>
        {hint && <div className="text-[11px] text-fg-3">{hint}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}
