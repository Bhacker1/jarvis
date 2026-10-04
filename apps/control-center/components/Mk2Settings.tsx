"use client";
// Mark II settings sections (Provider, Persona, Voice, Pulse, Calls, Shell
// allowlist, Approvals). Rendered inside app/settings/page.tsx above the Mark I cards.
import { useCallback, useEffect, useState } from "react";
import { Bot, KeyRound, FlaskConical, Check, UserRound, Activity, Terminal, ShieldCheck, Eye, EyeOff, Trash2, PhoneCall, Ear, Mic, RefreshCw } from "lucide-react";
import type { ProviderInfo, PresenceStatus, PresenceState, PresenceTestResult, PermissionState } from "@jarvis/shared";
import { api, DEFAULT_CALLS_SETTINGS, type Mk2Settings, type Mk2SettingsUpdate, type ProviderPreferred, type AgentEffort, type CallsSettings } from "@/lib/api";
import { presenceApi } from "@/lib/ears";
import { useGlobalEvents } from "@/lib/ws";
import { Card, Button, Input, Select, Label, Textarea, Badge, cn } from "@/components/ui";
import { Toggle, AsyncButton, ErrorBox, LoadingRows, Segmented, useFlash, Pill } from "@/components/mk2";
import { VoiceSettingsCard } from "@/components/VoiceSettings";

const MODEL_PRESETS = [
  { value: "claude-opus-5-5", label: "Opus 5.5 — best" },
  { value: "claude-sonnet-5-5", label: "Sonnet 5.5 — balanced" },
  { value: "claude-haiku-4-5", label: "Haiku 4.5 — fast" },
];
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
    <>
      <div className="flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Mark II</h2>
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
      <div className="my-2 flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Mark I</h2>
      </div>
    </>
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

function H({ icon: Icon, color, children, right }: { icon: React.ComponentType<{ size?: number; className?: string }>; color: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="mb-3 flex items-center justify-between gap-2">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
        <Icon size={16} className={color} /> {children}
      </h2>
      {right}
    </div>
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

  return (
    <Card>
      <H
        icon={Bot}
        color="text-indigo-300"
        right={
          provider && (
            <Pill tone={provider.ready ? "emerald" : "red"} title={provider.detail ?? provider.reason}>
              {provider.ready ? `${provider.label} ready` : "not ready"}
            </Pill>
          )
        }
      >
        Model provider
      </H>
      {provider && !provider.ready && <p className="mb-3 text-xs text-amber-200">{provider.detail ?? "No provider is ready. Add an API key below or sign in to the Claude CLI."}</p>}
      {provider?.ready && provider.detail && <p className="mb-3 text-xs text-zinc-500">{provider.detail}</p>}

      <div className="mb-4">
        <Label>Preferred provider</Label>
        <Segmented<ProviderPreferred>
          value={s.provider.preferred}
          onChange={(v) => put({ provider: { preferred: v } }, `Provider: ${v}`).catch((e) => onError(e.message))}
          options={[
            { value: "auto", label: "Auto" },
            { value: "anthropic", label: "Anthropic API" },
            { value: "claude-cli", label: "Claude CLI" },
          ]}
        />
        <p className="mt-1 text-[11px] text-zinc-500">Auto: API when a key is available, else your Claude Code subscription login.</p>
      </div>

      <div className="mb-4 rounded-xl border border-white/10 bg-black/20 p-3">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs font-medium text-zinc-300">
            <KeyRound size={13} /> Anthropic API key
          </span>
          {a.hasApiKey ? (
            <span className="flex items-center gap-2 text-xs">
              <code className="mono rounded bg-white/5 px-2 py-0.5 text-emerald-300">••••{a.apiKeyLast4 ?? "????"}</code>
              <Badge>{a.apiKeySource === "env" ? "from ANTHROPIC_API_KEY" : "stored (encrypted)"}</Badge>
              {a.apiKeySource === "secret" && (
                <button onClick={() => clearKey().catch((e) => onError(e.message))} title="Remove key" className="text-zinc-500 hover:text-red-300">
                  <Trash2 size={13} />
                </button>
              )}
            </span>
          ) : (
            <span className="text-xs text-zinc-500">none stored</span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Input
            type={show ? "text" : "password"}
            autoComplete="off"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder={a.hasApiKey ? "Paste a new key to replace" : "sk-ant-…"}
            onKeyDown={(e) => {
              if (e.key === "Enter") saveKey().catch((er) => onError(er.message));
            }}
          />
          <button type="button" onClick={() => setShow((v) => !v)} className="text-zinc-500 hover:text-zinc-200" aria-label={show ? "Hide" : "Show"}>
            {show ? <EyeOff size={14} /> : <Eye size={14} />}
          </button>
          <AsyncButton onClick={saveKey} disabled={!key.trim()} onError={onError}>
            Save key
          </AsyncButton>
          <AsyncButton variant="ghost" onClick={runTest} onError={onError} title="Run one tiny completion">
            <FlaskConical size={14} className="sm:mr-1" />
            <span className="hidden sm:inline">Test</span>
          </AsyncButton>
        </div>
        {test && (
          <div className={cn("mt-2 flex items-center gap-1.5 text-xs", test.ok ? "text-emerald-300" : "text-red-300")}>
            {test.ok && <Check size={13} />}
            {test.detail}
            {test.latencyMs != null ? ` · ${test.latencyMs} ms` : ""}
          </div>
        )}
        <p className="mt-2 text-[11px] text-zinc-500">The key is write-only: it is encrypted at rest and never shown again.</p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <Label>Model</Label>
          {customModel ? (
            <div className="flex items-center gap-2">
              <Input value={model} onChange={(e) => setModel(e.target.value)} placeholder="claude-…" className="mono" />
              <Button variant="ghost" size="sm" onClick={() => { setCustomModel(false); setModel(MODEL_PRESETS[0].value); }}>
                Presets
              </Button>
            </div>
          ) : (
            <Select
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
          )}
        </div>
        <div>
          <Label>Fast model (memory, pulse triage, titles)</Label>
          <Input value={fastModel} onChange={(e) => setFastModel(e.target.value)} className="mono" list="fast-models" />
          <datalist id="fast-models">
            {MODEL_PRESETS.map((m) => (
              <option key={m.value} value={m.value} />
            ))}
          </datalist>
        </div>
        <div>
          <Label>Effort</Label>
          <Segmented<AgentEffort>
            size="sm"
            value={s.agent.effort}
            onChange={(v) => put({ agent: { effort: v } }, `Effort: ${v}`).catch((e) => onError(e.message))}
            options={EFFORTS.map((e) => ({ value: e, label: e }))}
          />
        </div>
        <div>
          <Label>Max tool iterations per turn</Label>
          <Input type="number" min={1} max={200} value={maxIter} onChange={(e) => setMaxIter(Number(e.target.value))} />
        </div>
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
    </Card>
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
    <Card>
      <H icon={UserRound} color="text-violet-300">
        Persona
      </H>
      <Label>How JARVIS addresses you</Label>
      <div className="flex flex-wrap items-center gap-2">
        <Segmented<"sir" | "name" | "none">
          value={mode}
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
          <div className="flex items-center gap-2">
            <Input value={name.trim()} onChange={(e) => setName(e.target.value || " ")} placeholder="Your first name" className="w-44" maxLength={40} />
            <AsyncButton size="sm" disabled={!name.trim()} onClick={() => put({ persona: { address: name.trim() } }, `Noted, ${name.trim()}.`)} onError={onError}>
              Save
            </AsyncButton>
          </div>
        )}
      </div>
      <p className="mt-2 text-[11px] text-zinc-500">Calm, precise, dry British wit. Reports outcomes before details; asks for approval in one line.</p>
    </Card>
  );
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

function PulseCard({ s, put, onError }: CardProps) {
  const [p, setP] = useState(s.pulse);
  useEffect(() => setP(s.pulse), [s.pulse]);
  const dirty = JSON.stringify(p) !== JSON.stringify(s.pulse);
  const hhmm = /^\d{2}:\d{2}$/;
  return (
    <Card>
      <H icon={Activity} color="text-emerald-300">
        Pulse
      </H>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div>
          <Label>Interval (min)</Label>
          <Input type="number" min={1} max={1440} value={p.intervalMin} onChange={(e) => setP({ ...p, intervalMin: Number(e.target.value) })} />
        </div>
        <div>
          <Label>Debounce (s)</Label>
          <Input type="number" min={0} max={600} value={p.debounceSec} onChange={(e) => setP({ ...p, debounceSec: Number(e.target.value) })} />
        </div>
        <div>
          <Label>Quiet from</Label>
          <Input type="time" value={p.quietStart} onChange={(e) => setP({ ...p, quietStart: e.target.value })} />
        </div>
        <div>
          <Label>Quiet until</Label>
          <Input type="time" value={p.quietEnd} onChange={(e) => setP({ ...p, quietEnd: e.target.value })} />
        </div>
      </div>
      <div className="mt-3">
        <Label>Notify on</Label>
        <div className="flex flex-wrap gap-1.5">
          {Array.from(new Set([...CHANNEL_OPTIONS, ...p.channels])).map((c) => {
            const on = p.channels.includes(c);
            return (
              <button
                key={c}
                type="button"
                aria-pressed={on}
                onClick={() => setP({ ...p, channels: on ? p.channels.filter((x) => x !== c) : [...p.channels, c] })}
                className={cn("rounded-lg border px-2.5 py-1 text-xs transition", on ? "border-indigo-400/40 bg-indigo-500/20 text-indigo-100" : "border-white/10 text-zinc-400 hover:text-zinc-200")}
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
    </Card>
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
    <Card>
      <H icon={Terminal} color="text-amber-300">
        Shell allowlist
      </H>
      <p className="mb-2 text-xs text-zinc-400">
        One regular expression per line. A <code className="mono">run_command</code> whose command matches runs without asking; everything else needs approval.
      </p>
      <Textarea rows={Math.max(3, Math.min(10, lines.length + 1))} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} className={cn("mono text-xs", bad.length > 0 && "border-red-400/60")} aria-label="Shell allowlist" />
      {bad.length > 0 && <div className="mt-1 text-xs text-red-300">Invalid regex: {bad.join(", ")}</div>}
      <div className="mt-2 flex justify-end">
        <AsyncButton disabled={!dirty || bad.length > 0} onClick={() => put({ shell: { allow: lines } }, "Allowlist saved")} onError={onError}>
          Save allowlist
        </AsyncButton>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------

function ApprovalsCard({ s, put, onError }: CardProps) {
  const [t, setT] = useState(s.approvals.timeoutMin);
  useEffect(() => setT(s.approvals.timeoutMin), [s.approvals.timeoutMin]);
  return (
    <Card>
      <H icon={ShieldCheck} color="text-rose-300">
        Approvals
      </H>
      <div className="flex items-end gap-3">
        <div className="w-40">
          <Label>Timeout (minutes)</Label>
          <Input type="number" min={1} max={1440} value={t} onChange={(e) => setT(Number(e.target.value))} />
        </div>
        <AsyncButton disabled={t === s.approvals.timeoutMin || !(t >= 1)} onClick={() => put({ approvals: { timeoutMin: Math.max(1, Math.min(1440, Math.round(t))) } }, "Timeout saved")} onError={onError}>
          Save
        </AsyncButton>
      </div>
      <p className="mt-2 text-[11px] text-zinc-500">
        A pending approval that is not decided in time is treated as declined. Decide from the JARVIS page, the dashboard, or any paired channel with <code className="mono">approve CODE</code>.
      </p>
    </Card>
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
    <Card>
      <H icon={PhoneCall} color="text-emerald-300" right={<Pill tone={c.enabled ? "emerald" : "zinc"}>{c.enabled ? "on" : "off"}</Pill>}>
        Calls
      </H>
      <p className="mb-3 text-xs text-zinc-400">
        JARVIS rings this app like a phone call: a push notification plus an in-app ring, then a live voice conversation. Free, carrier-free — it only needs the PWA installed with notifications allowed.
        {c.backend === "twilio" && <> Twilio is selected as the backend; its settings are kept but the PWA path is what this page controls.</>}
      </p>
      {legacyDaemon && <p className="mb-3 text-xs text-amber-300">The running daemon has no Calls settings yet — restart it on a build that includes the calling channel.</p>}

      <div className="flex flex-col gap-3">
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
            <Input type="number" min={1} max={60} value={c.maxMinutes} onChange={(e) => setC({ ...c, maxMinutes: Number(e.target.value) })} aria-label="Max call minutes" className={cn(!minutesOk && "border-red-400/60")} />
          </div>
        </SettingRow>
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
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
            <PhoneCall size={13} className="mr-1 inline" /> Test call
          </AsyncButton>
          {testMsg && <span className="text-xs text-emerald-300">{testMsg}</span>}
          {testErr && <span className="text-xs text-red-300">{testErr}</span>}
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
    </Card>
  );
}

// ---------------------------------------------------------------------------

const PRESENCE_POLL_MS = 3000;

function permTone(p: PermissionState): "emerald" | "red" | "amber" | "zinc" {
  return p === "granted" ? "emerald" : p === "denied" || p === "restricted" ? "red" : p === "undetermined" ? "amber" : "zinc";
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
  const stateTone = state === "listening" ? "emerald" : state === "capturing" || state === "thinking" ? "indigo" : state === "speaking" ? "violet" : state === "error" ? "red" : state === "starting" ? "amber" : "zinc";
  const wakeOk = /^[\p{L}\p{N}' -]{2,40}$/u.test(wakeWord.trim());
  const wakeDirty = wakeWord.trim() !== s.wakeWord;

  return (
    <Card>
      <H
        icon={Ear}
        color="text-sky-300"
        right={
          <span className="flex items-center gap-1.5">
            <Pill tone={stateTone} live={state === "listening" || state === "capturing"}>
              {st.supported ? (s.enabled ? state : "off") : "Mac only"}
            </Pill>
            <button onClick={load} title="Refresh" className="text-zinc-500 hover:text-zinc-200" aria-label="Refresh presence status">
              <RefreshCw size={13} />
            </button>
          </span>
        }
      >
        Presence
      </H>
      <p className="mb-3 text-xs text-zinc-400">
        Hands-free JARVIS on this Mac: say <span className="text-zinc-200">“{s.wakeWord}”</span> and your request. Speech is recognised on-device where macOS supports it, a short chime confirms the wake word, and
        “stop” or “never mind” cancels. On the phone, use the ear button on the JARVIS page instead.
      </p>

      {!st.supported && <p className="mb-3 text-xs text-amber-300">This daemon runs on {st.platform}; ambient listening needs the Mac (or the Mac node).</p>}

      <div className="flex flex-col gap-3">
        <SettingRow label="Listen on this Mac" hint="Opens the microphone and runs the wake-word helper whenever the daemon is up.">
          <Toggle checked={s.enabled} onChange={(v) => save({ enabled: v }, v ? "Listening on this Mac" : "Listening off")} label="Listen on this Mac" disabled={!st.supported} />
        </SettingRow>
        <SettingRow label="Wake word" hint='"jarvis" also matches common mis-hearings (jarvs, javis, charvis).'>
          <div className="flex items-center gap-2">
            <Input value={wakeWord} onChange={(e) => setWakeWord(e.target.value)} className={cn("w-36", !wakeOk && "border-red-400/60")} maxLength={40} aria-label="Wake word" />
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
        <div className="mt-4 rounded-xl border border-white/10 bg-black/20 p-3 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-zinc-400">Helper</span>
            <Pill tone={st.helper.compiled ? "emerald" : st.helper.compiling ? "amber" : st.helper.swiftc ? "zinc" : "red"} title={st.helper.binaryPath}>
              {st.helper.compiled ? "compiled" : st.helper.compiling ? "compiling…" : st.helper.swiftc ? "compiles on first use" : "swiftc missing"}
            </Pill>
            <span className="ml-2 mr-1 text-zinc-400">Microphone</span>
            <Pill tone={permTone(st.permissions.microphone)}>{st.permissions.microphone}</Pill>
            <span className="ml-2 mr-1 text-zinc-400">Speech Recognition</span>
            <Pill tone={permTone(st.permissions.speech)}>{st.permissions.speech}</Pill>
            {st.permissions.onDevice !== null && <Pill tone={st.permissions.onDevice ? "emerald" : "amber"}>{st.permissions.onDevice ? "on-device" : "server recognition"}</Pill>}
            {typeof st.level === "number" && st.running && (
              <span className="ml-auto flex items-center gap-1 text-zinc-400" title="Microphone level (RMS)">
                <Mic size={12} />
                <span className="inline-block h-1.5 w-20 overflow-hidden rounded-full bg-white/10">
                  <span className="block h-full rounded-full bg-sky-400 transition-[width]" style={{ width: `${Math.min(100, Math.round(Math.sqrt(st.level) * 100))}%` }} />
                </span>
              </span>
            )}
          </div>
          {(st.state.lastUtterance || st.state.heard) && (
            <div className="mt-2 text-zinc-400">
              {st.state.heard ? (
                <>
                  hearing: <span className="text-zinc-200">“{st.state.heard}”</span>
                </>
              ) : (
                <>
                  last heard: <span className="text-zinc-200">“{st.state.lastUtterance}”</span>
                </>
              )}
            </div>
          )}
          {st.error && <div className="mt-2 text-red-300">{st.error}</div>}
          {st.instructions.length > 0 && (
            <ul className="mt-2 list-disc space-y-1 pl-4 text-zinc-300">
              {st.instructions.map((i) => (
                <li key={i}>{i}</li>
              ))}
            </ul>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <AsyncButton variant="ghost" size="sm" onClick={runTest} disabled={testing} onError={onError} title='Speaks "Listening, sir." then samples the microphone for 3 seconds'>
              <FlaskConical size={13} className="mr-1 inline" /> {testing ? "Listening for 3 s…" : "Test microphone"}
            </AsyncButton>
            {test && (
              <span className={cn("text-xs", test.ok ? "text-emerald-300" : "text-amber-300")}>
                {test.ok && <Check size={13} className="mr-1 inline" />}
                {test.detail}
                {test.spoke ? "" : " (could not speak the test line)"}
              </span>
            )}
          </div>
          <p className="mt-2 text-[11px] text-zinc-500">
            The helper is a small Swift program compiled from <code className="mono">presence/helper/jarvis-ears.swift</code> into the JARVIS data folder; macOS asks for Microphone and Speech Recognition access on
            first start. The microphone is paused whenever JARVIS speaks so it never hears itself — only a clearly louder voice interrupts it.
          </p>
        </div>
      )}
    </Card>
  );
}

function SettingRow({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0">
        <div className="text-sm text-zinc-200">{label}</div>
        {hint && <div className="text-[11px] text-zinc-500">{hint}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}
