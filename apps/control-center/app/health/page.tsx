"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Upload, Sparkles } from "lucide-react";
import { HEALTH_CHANNEL, type HealthSummary, type HealthSeries } from "@jarvis/shared";
import { api } from "@/lib/api";
import { useChannelEvents } from "@/lib/ws";
import { PageTitle, Empty } from "@/components/ui";
import { Button, Label, Spinner } from "@/components/primitives";

export default function HealthPage() {
  const [summary, setSummary] = useState<HealthSummary | null>(null);
  const [status, setStatus] = useState<{ totalDays: number; lastIngestAt: number | null } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadErr, setUploadErr] = useState<string | null>(null);
  const [insights, setInsights] = useState("");
  const [insightsErr, setInsightsErr] = useState<string | null>(null);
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
    setInsightsErr(null);
    try {
      const r = await api.healthInsights();
      setInsights(r.text);
    } catch (e) {
      setInsightsErr((e as Error).message);
    } finally {
      setLoadingInsights(false);
    }
  }

  const hasData = summary?.hasData;

  return (
    <div className="mx-auto max-w-4xl min-w-0">
      <PageTitle
        title="Health & Sleep"
        subtitle={
          status?.lastIngestAt
            ? `${status.totalDays} days of data · last import ${new Date(status.lastIngestAt).toLocaleDateString()}`
            : "Your Apple Health data, trends, and AI recommendations."
        }
      />

      {/* Upload */}
      <section aria-labelledby="health-import" className="mb-8 border-y border-rule py-3">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <Label as="h2" id="health-import" className="text-fg">
              Import Apple Health
            </Label>
            <p className="mt-1 text-[13px] text-fg-2">
              iPhone → Health app → your profile → Export All Health Data → drop the <code className="mono text-fg">export.zip</code> here.
            </p>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            {uploading && (
              <span role="status" className="label flex items-center gap-2 text-signal">
                <Spinner label="Parsing" /> PARSING <span className="num">{progress.toLocaleString()}</span> RECORDS
              </span>
            )}
            <label htmlFor="health-file" className="sr-only">
              Apple Health export.zip
            </label>
            <input id="health-file" ref={fileRef} type="file" accept=".zip" hidden onChange={onFile} />
            <Button
              variant="primary"
              onClick={() => fileRef.current?.click()}
              disabled={uploading}
              icon={<Upload size={16} strokeWidth={1.5} aria-hidden />}
            >
              Upload export.zip
            </Button>
          </div>
        </div>
        {uploadErr && !uploading && (
          <div role="alert" className="mt-3 flex min-w-0 gap-3 border border-signal px-3 py-2 text-[13px] text-fg">
            <span className="label shrink-0 text-signal">[FAILED]</span>
            <span className="min-w-0 break-words">{uploadErr}</span>
          </div>
        )}
      </section>

      {!hasData ? (
        <Empty>No health data yet. Upload your Apple Health export to see trends.</Empty>
      ) : (
        <>
          <section aria-label="Metrics" className="min-w-0 overflow-x-auto">
            <table className="w-full min-w-[560px] border-collapse text-[13px]">
              <thead>
                <tr className="border-b border-rule-strong">
                  <th scope="col" className="label h-8 px-3 text-left font-normal text-fg-3">Metric</th>
                  <th scope="col" className="label h-8 px-3 text-right font-normal text-fg-3">Latest</th>
                  <th scope="col" className="label h-8 px-3 text-right font-normal text-fg-3">30d avg</th>
                  <th scope="col" className="label h-8 px-3 text-right font-normal text-fg-3">Days</th>
                  <th scope="col" className="label h-8 px-3 text-right font-normal text-fg-3">Trend</th>
                </tr>
              </thead>
              <tbody>
                {summary!.series.map((s) => (
                  <MetricRow key={s.metric} s={s} />
                ))}
              </tbody>
            </table>
          </section>

          <section aria-labelledby="health-ai" className="mt-8">
            <div className="mb-3 flex min-w-0 items-center justify-between gap-3 border-b border-rule pb-2">
              <Label as="h2" id="health-ai" className="flex items-center gap-2 text-fg-2">
                <Sparkles size={16} strokeWidth={1.5} aria-hidden /> AI recommendations
              </Label>
              <Button variant="secondary" size="sm" onClick={getInsights} disabled={loadingInsights}>
                {loadingInsights ? <Spinner label="Generating" /> : "Generate"}
              </Button>
            </div>
            {insightsErr ? (
              <div role="alert" className="flex min-w-0 gap-3 border border-signal px-3 py-2 text-[13px] text-fg">
                <span className="label shrink-0 text-signal">[FAILED]</span>
                <span className="min-w-0 break-words">{insightsErr}</span>
              </div>
            ) : insights ? (
              <div className="whitespace-pre-wrap break-words text-[15px] leading-[1.5] text-fg">{insights}</div>
            ) : (
              <p className="text-[13px] text-fg-3">
                Generate personalized recommendations from your last 30 days — or just ask JARVIS in chat.
              </p>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function MetricRow({ s }: { s: HealthSeries }) {
  const fmt = (v: number | null | undefined) =>
    v == null ? "—" : s.metric === "HKQuantityTypeIdentifierStepCount" ? Math.round(v).toLocaleString() : v.toFixed(1);
  return (
    <tr className="border-b border-rule">
      <th scope="row" className="min-w-0 px-3 py-2 text-left font-normal">
        <div className="truncate text-fg">{s.label}</div>
        <div className="label text-fg-3">{s.unit}</div>
      </th>
      <td className="mono px-3 py-2 text-right text-[15px] text-fg">{fmt(s.latest)}</td>
      <td className="mono px-3 py-2 text-right text-fg-2">{fmt(s.average)}</td>
      <td className="mono px-3 py-2 text-right text-fg-2">{s.points.length}</td>
      <td className="px-3 py-2 text-right">
        <Sparkline points={s.points.map((p) => p.value)} label={`${s.label} trend, ${s.points.length} days`} />
      </td>
    </tr>
  );
}

/** fg-3 line; the latest value is the single signal-highlighted point. */
function Sparkline({ points, label }: { points: number[]; label: string }) {
  if (points.length < 2) return <div className="ml-auto h-8 w-32" aria-hidden />;
  const w = 128;
  const h = 32;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const range = max - min || 1;
  const step = w / (points.length - 1);
  const y = (v: number) => h - ((v - min) / range) * h;
  const d = points.map((v, i) => `${i === 0 ? "M" : "L"} ${(i * step).toFixed(1)} ${y(v).toFixed(1)}`).join(" ");
  const last = points[points.length - 1];
  return (
    <svg width={w} height={h} role="img" aria-label={label} className="ml-auto inline-block overflow-visible align-middle">
      <path d={d} fill="none" stroke="var(--fg-3)" strokeWidth={1.5} strokeLinejoin="miter" strokeLinecap="square" />
      <rect x={w - 2.5} y={y(last) - 2.5} width={5} height={5} fill="var(--signal)" />
    </svg>
  );
}
