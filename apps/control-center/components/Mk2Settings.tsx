"use client";
// Mark II settings sections (Provider, Persona, Voice, Pulse, Shell allowlist,
// Approvals). Rendered inside app/settings/page.tsx above the Mark I cards.
import { useCallback, useEffect, useState } from "react";
import { Bot, KeyRound, FlaskConical, Check, UserRound, Volume2, Activity, Terminal, ShieldCheck, Eye, EyeOff, Trash2 } from "lucide-react";
import type { ProviderInfo } from "@jarvis/shared";
import { api, type Mk2Settings, type Mk2SettingsUpdate, type ProviderPreferred, type AgentEffort } from "@/lib/api";
import { Card, Button, Input, Select, Label, Textarea, Badge, cn } from "@/components/ui";
import { Toggle, AsyncButton, ErrorBox, LoadingRows, Segmented, useFlash, Pill } from "@/components/mk2";
import { listVoices, speak, speechOutputSupported } from "@/lib/voice";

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
      <VoiceCard s={s} put={put} onError={(m) => flash(m, "err")} />
      <PulseCard s={s} put={put} onError={(m) => flash(m, "err")} />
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

function VoiceCard({ s, put, onError }: CardProps) {
  const [voices, setVoices] = useState<string[]>([]);
  const [voice, setVoice] = useState(s.voice.voice);
  useEffect(() => setVoice(s.voice.voice), [s.voice.voice]);
  useEffect(() => {
    if (!speechOutputSupported()) return;
    const upd = () => setVoices(listVoices().filter((v) => /^en/i.test(v.lang)).map((v) => v.name));
    upd();
    const t = setTimeout(upd, 500);
    return () => clearTimeout(t);
  }, []);
  return (
    <Card>
      <H
        icon={Volume2}
        color="text-sky-300"
        right={<Toggle checked={s.voice.enabled} onChange={(v) => put({ voice: { enabled: v } }, v ? "Voice on" : "Voice off").catch((e) => onError(e.message))} label="Voice enabled" />}
      >
        Voice
      </H>
      <p className="mb-3 text-xs text-zinc-400">
        On the Mac, JARVIS speaks notifications with <code className="mono">say -v {s.voice.voice || "Daniel"}</code>. In the browser the JARVIS page uses the closest en-GB voice.
      </p>
      <div className="flex items-end gap-2">
        <div className="flex-1">
          <Label>Voice name</Label>
          <Input value={voice} onChange={(e) => setVoice(e.target.value)} list="voice-names" placeholder="Daniel" />
          <datalist id="voice-names">
            {Array.from(new Set(["Daniel", "Serena", "Oliver", "Kate", ...voices])).map((v) => (
              <option key={v} value={v} />
            ))}
          </datalist>
        </div>
        <Button variant="ghost" onClick={() => speak("Good evening, sir. All systems are nominal.", { voice })} disabled={!speechOutputSupported()} title="Preview in the browser">
          Preview
        </Button>
        <AsyncButton disabled={voice.trim() === s.voice.voice || !voice.trim()} onClick={() => put({ voice: { voice: voice.trim() } }, "Voice saved")} onError={onError}>
          Save
        </AsyncButton>
      </div>
    </Card>
  );
}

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
