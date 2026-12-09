"use client";
import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { MODEL_CATALOG, type SystemInfo, type GoogleStatus } from "@jarvis/shared";
import { api } from "@/lib/api";
import { enablePush } from "@/lib/push";
import { Button, Field, Input, Select, Label, Tag, cn } from "@/components/primitives";
import { SectionTitle, CopyButton } from "@/components/mk2";
import { gb } from "@/lib/format";
import { Mk2SettingsSections } from "@/components/Mk2Settings";
import { SystemHeader, SystemPanel, SYSTEM_PENDING_TAB, type SystemTab } from "@/app/system/SystemTabs";

const MODELS = [
  { value: "", label: "Default (inherit)" },
  ...MODEL_CATALOG.map((m) => ({ value: m.id, label: m.label })),
];

/** /settings/ hosts two SYSTEM tabs: SETTINGS (this file) and AGENT (#agent, Mk2Settings). */
export default function SettingsPage() {
  const [tab, setTab] = useState<"settings" | "agent">("settings");

  useEffect(() => {
    const sync = () => {
      let pending: string | null = null;
      try {
        pending = sessionStorage.getItem(SYSTEM_PENDING_TAB);
      } catch {
        /* storage unavailable */
      }
      setTab(window.location.hash === "#agent" || pending === "agent" ? "agent" : "settings");
    };
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  function selectLocal(t: SystemTab): boolean {
    if (t === "connectors") return false;
    setTab(t);
    const url = window.location.pathname + window.location.search + (t === "agent" ? "#agent" : "");
    window.history.replaceState(window.history.state, "", url);
    return true;
  }

  return (
    <div className="mx-auto min-w-0 max-w-6xl">
      <SystemHeader tab={tab} onLocalChange={selectLocal} />
      {/* Both panels stay mounted so unsaved edits survive a tab switch. */}
      <SystemPanel tab="settings" hidden={tab !== "settings"} className="max-w-3xl">
        <GeneralSettings />
      </SystemPanel>
      <SystemPanel tab="agent" hidden={tab !== "agent"} className="max-w-3xl">
        <Mk2SettingsSections />
      </SystemPanel>
    </div>
  );
}

function GeneralSettings() {
  const [sys, setSys] = useState<SystemInfo | null>(null);
  const [concurrency, setConcurrency] = useState(2);
  const [briefingHour, setBriefingHour] = useState(8);
  const [defaultModel, setDefaultModel] = useState("");
  const [defaultPermissionMode, setDefaultPermissionMode] = useState("bypassPermissions");
  const [pushMsg, setPushMsg] = useState("");
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [google, setGoogle] = useState<GoogleStatus | null>(null);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");

  useEffect(() => {
    api
      .system()
      .then((s) => {
        setSys(s);
        setConcurrency(s.concurrency);
      })
      .catch(() => {});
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
    setSaveError(null);
    try {
      await api.updateSettings({ concurrency, briefingHour, defaultModel: defaultModel || null, defaultPermissionMode });
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      setSaved(false);
      setSaveError(`Not saved: ${(e as Error).message}`);
    }
  }

  async function saveGoogleConfig() {
    if (!clientId.trim() || !clientSecret.trim()) return;
    try {
      setGoogle(await api.setGoogleConfig(clientId.trim(), clientSecret.trim()));
      setClientId("");
      setClientSecret("");
      setSaveError(null);
    } catch (e) {
      setSaveError(`Google settings not saved: ${(e as Error).message}`);
    }
  }
  async function disconnectGoogle() {
    try {
      setGoogle(await api.disconnectGoogle());
      setSaveError(null);
    } catch (e) {
      setSaveError(`Google not disconnected: ${(e as Error).message}`);
    }
  }

  async function doEnablePush() {
    setPushMsg("…");
    const r = await enablePush();
    setPushMsg(r.message);
  }

  const tsUrl = sys?.tailscaleUrl;
  const pushFailed = pushMsg.startsWith("⚠️");

  return (
    <div className="flex min-w-0 flex-col gap-8">
      {/* System */}
      <section className="min-w-0">
        <SectionTitle>System</SectionTitle>
        <dl className="min-w-0">
          <KV k="Claude Code" v={sys ? sys.claudeOk ? <Tag>ready</Tag> : <Tag tone="fail">not found</Tag> : "…"} />
          <KV k="Auth source" v={sys?.apiKeySource === "none" || !sys?.apiKeySource ? "subscription login" : sys.apiKeySource} />
          <KV k="Available memory" v={`${gb(sys?.freeMemBytes)} / ${gb(sys?.totalMemBytes)} GB`} mono />
          <KV k="Running / queued" v={`${sys?.runningJobs ?? 0} / ${sys?.queuedJobs ?? 0}`} mono />
          <KV k="Data dir" v={sys?.dataDir ?? ""} mono />
          <KV k="Version" v={sys?.version ?? ""} mono />
        </dl>
      </section>

      {/* Jobs */}
      <section className="min-w-0">
        <SectionTitle>Jobs</SectionTitle>
        <p className="mb-3 text-[13px] text-fg-2">
          Max Claude Code jobs running at once. Kept low for your 16GB Mac — the queue also pauses automatically when memory is tight.
        </p>
        <div className="grid min-w-0 grid-cols-2 gap-3 sm:max-w-sm">
          <Field label="Concurrent jobs">
            {(p) => <Input {...p} type="number" min={1} max={8} value={concurrency} onChange={(e) => setConcurrency(Number(e.target.value))} />}
          </Field>
          <Field label="Briefing hour">
            {(p) => <Input {...p} type="number" min={0} max={23} value={briefingHour} onChange={(e) => setBriefingHour(Number(e.target.value))} />}
          </Field>
        </div>
        <div className="mt-3 grid min-w-0 gap-3 sm:grid-cols-2">
          <Field label="Default model (new jobs)">
            {(p) => (
              <Select {...p} value={defaultModel} onChange={(e) => setDefaultModel(e.target.value)}>
                {MODELS.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="Default permissions">
            {(p) => (
              <Select {...p} value={defaultPermissionMode} onChange={(e) => setDefaultPermissionMode(e.target.value)}>
                <option value="bypassPermissions">Autonomous</option>
                <option value="acceptEdits">Accept edits</option>
                <option value="plan">Plan only</option>
                <option value="default">Ask</option>
              </Select>
            )}
          </Field>
        </div>
        <div className="mt-3 flex min-w-0 flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 flex-1 text-[11px] text-fg-3">
            A daily briefing pushes at {briefingHour}:00. New Claude Code jobs default to the model + permissions above.
          </p>
          <Button variant="primary" onClick={save} icon={saved ? <Check size={16} strokeWidth={1.5} aria-hidden /> : undefined}>
            {saved ? "Saved" : "Save"}
          </Button>
        </div>
        {saveError && (
          <p role="alert" className="mt-2 border-l-2 border-signal bg-bg-1 px-3 py-2 text-[13px] text-fg">
            {saveError}
          </p>
        )}
      </section>

      {/* Google (business module) */}
      <section className="min-w-0">
        <SectionTitle action={google?.connected ? <Tag>connected</Tag> : google?.configured ? <Tag tone="strong">not authorized</Tag> : undefined}>
          Google (Gmail + Calendar)
        </SectionTitle>
        {google?.connected ? (
          <div className="flex min-w-0 items-center justify-between gap-3">
            <span className="min-w-0 truncate text-[13px] text-fg">Connected{google.email ? ` as ${google.email}` : ""}</span>
            <Button variant="secondary" size="sm" onClick={disconnectGoogle}>
              Disconnect
            </Button>
          </div>
        ) : google?.configured ? (
          <div className="flex min-w-0 flex-col items-start gap-3">
            <p className="text-[13px] text-fg-2">Client configured. Authorize JARVIS to draft emails and read your calendar:</p>
            <a
              href="/oauth/google/start"
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-8 shrink-0 items-center whitespace-nowrap border border-signal bg-signal px-3 text-[13px] font-medium text-on-signal transition-state hover:opacity-90"
            >
              Connect Google
            </a>
          </div>
        ) : (
          <div className="flex min-w-0 flex-col gap-3">
            <p className="text-[13px] text-fg-2">
              Create a Google Cloud OAuth client (Desktop app), enable the Gmail + Calendar APIs, and add this redirect URI:
            </p>
            <code className="mono block break-all border border-rule bg-bg-1 px-3 py-2 text-[11px] text-fg">http://127.0.0.1:4321/oauth/google/callback</code>
            <Field label="Client ID">
              {(p) => <Input {...p} value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="…apps.googleusercontent.com" />}
            </Field>
            <Field label="Client secret">
              {(p) => <Input {...p} value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} placeholder="GOCSPX-…" />}
            </Field>
            <Button variant="primary" onClick={saveGoogleConfig} className="self-start">
              Save Google client
            </Button>
          </div>
        )}
      </section>

      {/* Notifications */}
      <section className="min-w-0">
        <SectionTitle>Notifications</SectionTitle>
        <p className="mb-3 text-[13px] text-fg-2">Get a push when a job finishes or needs you — even with the app closed.</p>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button variant="secondary" onClick={doEnablePush}>
            Enable notifications
          </Button>
          <Button
            variant="secondary"
            onClick={() =>
              api
                .testPush()
                .then(() => setPushMsg("Test sent ✓"))
                .catch((e) => setPushMsg(`⚠️ ${(e as Error).message}`))
            }
          >
            Send test
          </Button>
          {pushMsg && (
            <span role="status" className={cn("min-w-0 text-[13px]", pushFailed ? "border border-signal px-2 py-1 text-fg" : "text-fg-2")}>
              {pushFailed && <span className="label mr-2 text-signal">[FAILED]</span>}
              {pushFailed ? pushMsg.replace(/^⚠️\s*/, "") : pushMsg}
            </span>
          )}
        </div>
      </section>

      {/* Remote access */}
      <section className="min-w-0">
        <SectionTitle>iPhone &amp; remote access</SectionTitle>
        {tsUrl ? (
          <div className="mb-3 min-w-0">
            <Label as="div" className="mb-1">
              Your JARVIS URL (Tailscale)
            </Label>
            <div className="flex min-w-0 items-center gap-2">
              <code className="mono min-w-0 flex-1 truncate border border-rule bg-bg-1 px-3 py-2 text-[11px] text-fg" title={tsUrl}>
                {tsUrl}
              </code>
              <CopyButton text={tsUrl} label="Copy URL" />
            </div>
          </div>
        ) : (
          <div className="mb-3 min-w-0 border-l-2 border-fg bg-bg-1 px-3 py-2 text-[13px] text-fg-2">
            Tailscale Serve isn&apos;t exposing the daemon yet. In Terminal, run:
            <pre className="mono mt-2 overflow-x-auto bg-bg px-3 py-2 text-[11px] text-fg">sudo tailscale serve --bg 4321</pre>
            (Enable HTTPS/MagicDNS once in the Tailscale admin console first.)
          </div>
        )}
        <ol className="ml-4 list-decimal space-y-1 text-[13px] text-fg-2">
          <li>Install the Tailscale app on your iPhone and sign into the same account.</li>
          <li>Open your JARVIS URL in Safari.</li>
          <li>
            Share → <Tag>Add to Home Screen</Tag> — launch it, then tap <em>Enable notifications</em> above.
          </li>
        </ol>
      </section>
    </div>
  );
}

function KV({ k, v, mono }: { k: string; v: React.ReactNode; mono?: boolean }) {
  return (
    <div className="flex min-h-8 min-w-0 items-center justify-between gap-4 border-b border-rule">
      <dt className="label shrink-0 text-fg-3">{k}</dt>
      <dd className={cn("min-w-0 truncate text-right text-fg", mono ? "mono text-[11px]" : "text-[13px]")} title={typeof v === "string" ? v : undefined}>
        {v}
      </dd>
    </div>
  );
}
