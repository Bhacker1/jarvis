"use client";
import { useEffect, useState } from "react";
import { Bell, Smartphone, Cpu, ShieldCheck, Copy, Mail, Sun, Check } from "lucide-react";
import type { SystemInfo, GoogleStatus } from "@jarvis/shared";
import { api } from "@/lib/api";
import { enablePush } from "@/lib/push";
import { Card, PageTitle, Button, Input, Select, Label, Badge } from "@/components/ui";
import { gb } from "@/lib/format";
import { Mk2SettingsSections } from "@/components/Mk2Settings";

const MODELS = [
  { value: "", label: "Default (inherit)" },
  { value: "claude-opus-4-8", label: "Opus 4.8" },
  { value: "claude-sonnet-4-6", label: "Sonnet 4.6" },
  { value: "claude-haiku-4-5-20251001", label: "Haiku 4.5" },
];

export default function SettingsPage() {
  const [sys, setSys] = useState<SystemInfo | null>(null);
  const [concurrency, setConcurrency] = useState(2);
  const [briefingHour, setBriefingHour] = useState(8);
  const [defaultModel, setDefaultModel] = useState("");
  const [defaultPermissionMode, setDefaultPermissionMode] = useState("bypassPermissions");
  const [pushMsg, setPushMsg] = useState("");
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);
  const [google, setGoogle] = useState<GoogleStatus | null>(null);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");

  useEffect(() => {
    api.system().then((s) => {
      setSys(s);
      setConcurrency(s.concurrency);
    });
    api
      .settings()
      .then((s) => {
        setBriefingHour(s.briefingHour ?? 8);
        setDefaultModel(s.defaultModel ?? "");
        setDefaultPermissionMode(s.defaultPermissionMode ?? "bypassPermissions");
      })
      .catch(() => {});
    api.googleStatus().then(setGoogle).catch(() => {});
  }, []);

  async function save() {
    await api
      .updateSettings({ concurrency, briefingHour, defaultModel: defaultModel || null, defaultPermissionMode })
      .catch(() => {});
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
  }

  async function saveGoogleConfig() {
    if (!clientId.trim() || !clientSecret.trim()) return;
    setGoogle(await api.setGoogleConfig(clientId.trim(), clientSecret.trim()));
    setClientId("");
    setClientSecret("");
  }
  async function disconnectGoogle() {
    setGoogle(await api.disconnectGoogle());
  }

  async function doEnablePush() {
    setPushMsg("…");
    const r = await enablePush();
    setPushMsg(r.message);
  }

  const tsUrl = sys?.tailscaleUrl;

  return (
    <div className="mx-auto max-w-2xl">
      <PageTitle title="Settings" subtitle="Provider, persona, pulse, safety — plus system, notifications and remote access." />

      <div className="flex flex-col gap-5">
        {/* Mark II */}
        <Mk2SettingsSections />

        {/* System */}
        <Card>
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-white">
            <ShieldCheck size={16} className="text-emerald-300" /> System
          </h2>
          <dl className="grid grid-cols-2 gap-y-2 text-sm">
            <Row k="Claude Code" v={sys?.claudeOk ? "✓ ready" : "✗ not found"} />
            <Row k="Auth source" v={sys?.apiKeySource === "none" || !sys?.apiKeySource ? "subscription login" : sys.apiKeySource} />
            <Row k="Available memory" v={`${gb(sys?.freeMemBytes)} / ${gb(sys?.totalMemBytes)} GB`} />
            <Row k="Running / queued" v={`${sys?.runningJobs ?? 0} / ${sys?.queuedJobs ?? 0}`} />
            <Row k="Data dir" v={sys?.dataDir ?? ""} mono />
            <Row k="Version" v={sys?.version ?? ""} />
          </dl>
        </Card>

        {/* Concurrency */}
        <Card>
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-white">
            <Cpu size={16} className="text-indigo-300" /> Job concurrency
          </h2>
          <p className="mb-3 text-xs text-zinc-400">
            Max Claude Code jobs running at once. Kept low for your 16GB Mac — the queue also pauses automatically when
            memory is tight.
          </p>
          <div className="flex items-end gap-3">
            <div className="w-28">
              <Label>Concurrent jobs</Label>
              <Input
                type="number"
                min={1}
                max={8}
                value={concurrency}
                onChange={(e) => setConcurrency(Number(e.target.value))}
              />
            </div>
            <div className="w-32">
              <Label>Briefing hour</Label>
              <Input
                type="number"
                min={0}
                max={23}
                value={briefingHour}
                onChange={(e) => setBriefingHour(Number(e.target.value))}
              />
            </div>
            <Button onClick={save}>{saved ? "Saved ✓" : "Save"}</Button>
          </div>
          <div className="mt-3 flex items-end gap-3">
            <div className="flex-1">
              <Label>Default model (new jobs)</Label>
              <Select value={defaultModel} onChange={(e) => setDefaultModel(e.target.value)}>
                {MODELS.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </Select>
            </div>
            <div className="flex-1">
              <Label>Default permissions</Label>
              <Select value={defaultPermissionMode} onChange={(e) => setDefaultPermissionMode(e.target.value)}>
                <option value="bypassPermissions">Autonomous</option>
                <option value="acceptEdits">Accept edits</option>
                <option value="plan">Plan only</option>
                <option value="default">Ask</option>
              </Select>
            </div>
          </div>
          <p className="mt-2 text-xs text-zinc-500">
            <Sun size={12} className="mr-1 inline" /> A daily briefing pushes at {briefingHour}:00. New Claude Code jobs
            default to the model + permissions above.
          </p>
        </Card>

        {/* Google (business module) */}
        <Card>
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-white">
            <Mail size={16} className="text-rose-300" /> Google (Gmail + Calendar)
          </h2>
          {google?.connected ? (
            <div className="flex items-center justify-between">
              <span className="text-sm text-zinc-200">
                Connected{google.email ? ` as ${google.email}` : ""} <Badge className="ml-1 text-emerald-300">●</Badge>
              </span>
              <Button variant="ghost" size="sm" onClick={disconnectGoogle}>
                Disconnect
              </Button>
            </div>
          ) : google?.configured ? (
            <div>
              <p className="mb-3 text-xs text-zinc-400">
                Client configured. Authorize JARVIS to draft emails and read your calendar:
              </p>
              <a href="/oauth/google/start" target="_blank" rel="noreferrer">
                <Button>Connect Google</Button>
              </a>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <p className="text-xs text-zinc-400">
                Create a Google Cloud OAuth client (Desktop app), enable the Gmail + Calendar APIs, and add this
                redirect URI:
              </p>
              <code className="mono rounded-lg bg-black/30 px-3 py-2 text-xs text-emerald-300">
                http://127.0.0.1:4321/oauth/google/callback
              </code>
              <Label>Client ID</Label>
              <Input value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="…apps.googleusercontent.com" />
              <Label>Client secret</Label>
              <Input value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} placeholder="GOCSPX-…" />
              <Button onClick={saveGoogleConfig}>Save Google client</Button>
            </div>
          )}
        </Card>

        {/* Notifications */}
        <Card>
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-white">
            <Bell size={16} className="text-amber-300" /> Notifications
          </h2>
          <p className="mb-3 text-xs text-zinc-400">
            Get a push when a job finishes or needs you — even with the app closed.
          </p>
          <div className="flex items-center gap-3">
            <Button variant="ghost" onClick={doEnablePush}>
              Enable notifications
            </Button>
            <Button
              variant="ghost"
              onClick={() =>
                api
                  .testPush()
                  .then(() => setPushMsg("Test sent ✓"))
                  .catch((e) => setPushMsg(`⚠️ ${(e as Error).message}`))
              }
            >
              Send test
            </Button>
            {pushMsg && <span className="text-xs text-zinc-400">{pushMsg}</span>}
          </div>
        </Card>

        {/* Remote access */}
        <Card>
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-white">
            <Smartphone size={16} className="text-violet-300" /> iPhone & remote access
          </h2>
          {tsUrl ? (
            <div className="mb-3">
              <Label>Your JARVIS URL (Tailscale)</Label>
              <div className="flex items-center gap-2">
                <code className="mono flex-1 truncate rounded-lg bg-black/30 px-3 py-2 text-xs text-emerald-300">
                  {tsUrl}
                </code>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    navigator.clipboard
                      ?.writeText(tsUrl)
                      .then(() => {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                      })
                      .catch(() => {})
                  }
                >
                  {copied ? <Check size={14} className="text-emerald-300" /> : <Copy size={14} />}
                </Button>
              </div>
            </div>
          ) : (
            <div className="mb-3 rounded-lg bg-black/30 p-3 text-xs text-zinc-400">
              Tailscale Serve isn&apos;t exposing the daemon yet. In Terminal, run:
              <pre className="mono mt-2 rounded bg-black/40 px-3 py-2 text-zinc-300">sudo tailscale serve --bg 4321</pre>
              (Enable HTTPS/MagicDNS once in the Tailscale admin console first.)
            </div>
          )}
          <ol className="ml-4 list-decimal space-y-1 text-xs text-zinc-400">
            <li>Install the Tailscale app on your iPhone and sign into the same account.</li>
            <li>Open your JARVIS URL in Safari.</li>
            <li>
              Share → <Badge>Add to Home Screen</Badge> — launch it, then tap{" "}
              <em>Enable notifications</em> above.
            </li>
          </ol>
        </Card>
      </div>
    </div>
  );
}

function Row({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return (
    <>
      <dt className="text-zinc-500">{k}</dt>
      <dd className={`text-right text-zinc-200 ${mono ? "mono text-xs" : ""}`}>{v}</dd>
    </>
  );
}
