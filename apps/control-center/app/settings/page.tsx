"use client";
import { useEffect, useState } from "react";
import { Bell, Smartphone, Cpu, ShieldCheck, Copy } from "lucide-react";
import type { SystemInfo } from "@jarvis/shared";
import { api } from "@/lib/api";
import { enablePush } from "@/lib/push";
import { Card, PageTitle, Button, Input, Label, Badge } from "@/components/ui";
import { gb } from "@/lib/format";

export default function SettingsPage() {
  const [sys, setSys] = useState<SystemInfo | null>(null);
  const [concurrency, setConcurrency] = useState(2);
  const [pushMsg, setPushMsg] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    api.system().then((s) => {
      setSys(s);
      setConcurrency(s.concurrency);
    });
  }, []);

  async function save() {
    await api.updateSettings({ concurrency });
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
  }

  async function doEnablePush() {
    setPushMsg("…");
    const r = await enablePush();
    setPushMsg(r.message);
  }

  const tsUrl = sys?.tailscaleUrl;

  return (
    <div className="mx-auto max-w-2xl">
      <PageTitle title="Settings" subtitle="System, notifications, and remote access." />

      <div className="flex flex-col gap-5">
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
            <Button onClick={save}>{saved ? "Saved ✓" : "Save"}</Button>
          </div>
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
            <Button variant="ghost" onClick={() => api.testPush()}>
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
                <Button variant="ghost" size="sm" onClick={() => navigator.clipboard?.writeText(tsUrl)}>
                  <Copy size={14} />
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
