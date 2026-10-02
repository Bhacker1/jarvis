"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Upload, Sparkles, HeartPulse, Activity } from "lucide-react";
import { HEALTH_CHANNEL, type HealthSummary, type HealthSeries } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useChannelEvents } from "@/lib/ws";
import { Card, PageTitle, Button, Empty, Spinner } from "@/components/ui";

export default function HealthPage() {
  const [summary, setSummary] = useState<HealthSummary | null>(null);
  const [status, setStatus] = useState<{ totalDays: number; lastIngestAt: number | null } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadErr, setUploadErr] = useState<string | null>(null);
  const [insights, setInsights] = useState("");
  const [loadingInsights, setLoadingInsights] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const handled = useRef(0);
  const events = useChannelEvents(HEALTH_CHANNEL);

  const load = useCallback(() => {
    api.healthSummary(30).then(setSummary).catch(() => {});
    api.healthStatus().then(setStatus).catch(() => {});
  }, []);
  useEffect(() => load(), [load]);

  const progress = useMemo(() => {
    const last = [...events].reverse().find((e) => e.type === "progress");
    return last ? (last.payload as any).records : 0;
  }, [events]);

  useEffect(() => {
    for (const e of events) {
      if (e.type !== "status" || e.seq <= handled.current) continue;
      const st = (e.payload as any)?.status;
      if (st === "succeeded" || st === "failed") {
        handled.current = e.seq;
        setUploading(false);
        load();
      }
    }
  }, [events, load]);

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    setUploadErr(null);
    handled.current = 0;
    e.target.value = "";
    try {
      await api.uploadHealth(file);
    } catch (err) {
      // e.g. 409 "an ingestion is already running" — never leave the spinner stuck.
      setUploading(false);
      setUploadErr((err as Error).message || "Upload failed");
    }
  }

  async function getInsights() {
    setLoadingInsights(true);
    setInsights("");
    try {
      const r = await api.healthInsights();
      setInsights(r.text);
    } catch (e) {
      setInsights(`⚠️ ${(e as Error).message}`);
    } finally {
      setLoadingInsights(false);
    }
  }

  const hasData = summary?.hasData;

  return (
    <div className="mx-auto max-w-4xl">
      <PageTitle
        title="Health & Sleep"
        subtitle={
          status?.lastIngestAt
            ? `${status.totalDays} days of data · last import ${new Date(status.lastIngestAt).toLocaleDateString()}`
            : "Your Apple Health data, trends, and AI recommendations."
        }
      />

      {/* Upload */}
      <Card className="mb-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-sm text-zinc-300">
            <div className="font-medium text-white">Import Apple Health</div>
            <div className="text-xs text-zinc-500">
              iPhone → Health app → your profile → Export All Health Data → drop the <code>export.zip</code> here.
            </div>
          </div>
          <div className="flex items-center gap-3">
            {uploading && (
              <span className="flex items-center gap-2 text-xs text-zinc-400">
                <Spinner /> parsing… {progress.toLocaleString()} records
              </span>
            )}
            {uploadErr && !uploading && <span className="text-xs text-red-300">{uploadErr}</span>}
            <input ref={fileRef} type="file" accept=".zip" hidden onChange={onFile} />
            <Button onClick={() => fileRef.current?.click()} disabled={uploading}>
              <Upload size={15} className="mr-1.5 inline" /> Upload export.zip
            </Button>
          </div>
        </div>
      </Card>

      {!hasData ? (
        <Empty>No health data yet. Upload your Apple Health export to see trends.</Empty>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            {summary!.series.map((s) => (
              <MetricCard key={s.metric} s={s} />
            ))}
          </div>

          <Card className="mt-6">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
                <Sparkles size={16} className="text-indigo-300" /> AI recommendations
              </h2>
              <Button variant="ghost" size="sm" onClick={getInsights} disabled={loadingInsights}>
                {loadingInsights ? <Spinner /> : "Generate"}
              </Button>
            </div>
            {insights ? (
              <div className="whitespace-pre-wrap text-sm text-zinc-200">{insights}</div>
            ) : (
              <p className="text-sm text-zinc-500">
                Generate personalized recommendations from your last 30 days — or just ask JARVIS in chat.
              </p>
            )}
          </Card>
        </>
      )}
    </div>
  );
}

function MetricCard({ s }: { s: HealthSeries }) {
  const fmt = (v: number | null | undefined) =>
    v == null ? "—" : s.metric === "HKQuantityTypeIdentifierStepCount" ? Math.round(v).toLocaleString() : v.toFixed(1);
  const icon = /HeartRate|HRV|SDNN/.test(s.metric) ? HeartPulse : Activity;
  const Icon = icon;
  return (
    <Card>
      <div className="mb-2 flex items-center justify-between">
        <span className="flex items-center gap-2 text-sm text-zinc-300">
          <Icon size={15} className="text-rose-300" /> {s.label}
        </span>
        <span className="text-xs text-zinc-500">{s.unit}</span>
      </div>
      <div className="flex items-end justify-between">
        <div>
          <div className="text-2xl font-semibold text-white">{fmt(s.latest)}</div>
          <div className="text-xs text-zinc-500">avg {fmt(s.average)} · {s.points.length}d</div>
        </div>
        <Sparkline points={s.points.map((p) => p.value)} />
      </div>
    </Card>
  );
}

function Sparkline({ points }: { points: number[] }) {
  if (points.length < 2) return <div className="h-10 w-32" />;
  const w = 128;
  const h = 40;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const range = max - min || 1;
  const step = w / (points.length - 1);
  const d = points
    .map((v, i) => `${i === 0 ? "M" : "L"} ${(i * step).toFixed(1)} ${(h - ((v - min) / range) * h).toFixed(1)}`)
    .join(" ");
  return (
    <svg width={w} height={h} className="overflow-visible">
      <path d={d} fill="none" stroke="#818cf8" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}
