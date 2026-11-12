"use client";
// Settings → Voice. Engine toggle (Kokoro local neural / macOS say), Kokoro
// voice picker (British first, from GET /api/voice/voices), speed slider,
// preview, enabled toggle and a model-status line polled while loading.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Volume2, Download, Loader2, CheckCircle2, AlertTriangle, Play, Square } from "lucide-react";
import { api, type Mk2Settings, type Mk2SettingsUpdate, type VoiceEngine, type VoiceInfo, type VoiceStatus } from "@/lib/api";
import { Card, Button, Input, Select, Label, cn } from "@/components/ui";
import { Toggle, AsyncButton, Segmented } from "@/components/mk2";
import { listVoices, speak, stopSpeaking, speechOutputSupported, invalidateVoiceSettings, useSpeaking } from "@/lib/voice";

type Put = (patch: Mk2SettingsUpdate, msg?: string) => Promise<void>;
export type VoiceCardProps = { s: Mk2Settings; put: Put; onError: (m: string) => void };

const PREVIEW_LINE = "Good evening, sir. All systems are operational.";
const DEFAULT_KOKORO_VOICE = "bm_fable";
const DEFAULT_SPEED = 0.95;
const STATUS_POLL_MS = 2000;

/** British voices first, then the rest; within a group keep server order. */
export function sortVoicesBritishFirst(list: VoiceInfo[]): VoiceInfo[] {
  const isGb = (v: VoiceInfo) => /gb/i.test(v.lang) || /^b[mf]_/i.test(v.id);
  return [...list.filter(isGb), ...list.filter((v) => !isGb(v))];
}

export function VoiceSettingsCard({ s, put, onError }: VoiceCardProps) {
  const settings = s.voice;
  const engine: VoiceEngine = settings.engine === "say" ? "say" : "kokoro";

  // Local draft state (saved on blur / Save) ---------------------------------
  const [kokoroVoice, setKokoroVoice] = useState(settings.kokoroVoice || DEFAULT_KOKORO_VOICE);
  const [sayVoice, setSayVoice] = useState(settings.voice || "Daniel");
  const [speed, setSpeed] = useState(typeof settings.speed === "number" ? settings.speed : DEFAULT_SPEED);
  useEffect(() => setKokoroVoice(settings.kokoroVoice || DEFAULT_KOKORO_VOICE), [settings.kokoroVoice]);
  useEffect(() => setSayVoice(settings.voice || "Daniel"), [settings.voice]);
  useEffect(() => setSpeed(typeof settings.speed === "number" ? settings.speed : DEFAULT_SPEED), [settings.speed]);

  // Kokoro voice list ---------------------------------------------------------
  const [voices, setVoices] = useState<VoiceInfo[] | null>(null);
  const [voicesErr, setVoicesErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api
      .voiceVoices()
      .then((v) => alive && setVoices(sortVoicesBritishFirst(v)))
      .catch((e) => alive && setVoicesErr((e as Error).message));
    return () => {
      alive = false;
    };
  }, []);

  // macOS/browser voice names for the legacy engine.
  const [browserVoices, setBrowserVoices] = useState<string[]>([]);
  useEffect(() => {
    if (!speechOutputSupported()) return;
    const upd = () => setBrowserVoices(listVoices().filter((v) => /^en/i.test(v.lang)).map((v) => v.name));
    upd();
    const t = setTimeout(upd, 500);
    return () => clearTimeout(t);
  }, []);

  // Model status (polled while loading) --------------------------------------
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [statusErr, setStatusErr] = useState<string | null>(null);
  const [preloading, setPreloading] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshStatus = useCallback(async () => {
    try {
      const st = await api.voiceStatus();
      setStatus(st);
      setStatusErr(null);
      return st;
    } catch (e) {
      setStatusErr((e as Error).message);
      return null;
    }
  }, []);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      const st = await refreshStatus();
      if (!alive) return;
      if (st?.loading || preloading) timer.current = setTimeout(tick, STATUS_POLL_MS);
    };
    tick();
    return () => {
      alive = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [refreshStatus, preloading]);

  async function preload() {
    setPreloading(true);
    try {
      const st = await api.voicePreload();
      setStatus(st);
      setStatusErr(null);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setPreloading(false);
      refreshStatus();
    }
  }

  // Save helpers ----------------------------------------------------------------
  const save = useCallback(
    async (patch: Partial<Mk2Settings["voice"]>, msg: string) => {
      await put({ voice: patch }, msg);
      invalidateVoiceSettings();
    },
    [put],
  );

  const speedDirty = Math.abs(speed - (settings.speed ?? DEFAULT_SPEED)) > 1e-6;
  const kokoroDirty = kokoroVoice !== (settings.kokoroVoice || DEFAULT_KOKORO_VOICE);
  const sayDirty = sayVoice.trim() !== (settings.voice || "") && sayVoice.trim() !== "";

  // Preview ---------------------------------------------------------------------
  const speaking = useSpeaking();
  function preview() {
    if (speaking) {
      stopSpeaking();
      return;
    }
    if (engine === "kokoro") speak(PREVIEW_LINE, { engine: "kokoro", voice: kokoroVoice, speed }).catch(() => {});
    else speak(PREVIEW_LINE, { engine: "synth", voice: sayVoice, speed }).catch(() => {});
  }

  const groupedVoices = useMemo(() => {
    const list = voices ?? [];
    const gb = list.filter((v) => /gb/i.test(v.lang) || /^b[mf]_/i.test(v.id));
    const rest = list.filter((v) => !gb.includes(v));
    return { gb, rest };
  }, [voices]);

  return (
    <Card>
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-fg">
          <Volume2 size={16} strokeWidth={1.5} className="text-fg-2" /> Voice
        </h2>
        <Toggle
          checked={settings.enabled}
          onChange={(v) => save({ enabled: v }, v ? "Voice on" : "Voice off").catch((e) => onError(e.message))}
          label="Voice enabled"
        />
      </div>

      {/* Engine */}
      <div className="mb-3">
        <Label>Engine</Label>
        <Segmented<VoiceEngine>
          value={engine}
          ariaLabel="Speech engine"
          onChange={(v) => save({ engine: v }, v === "kokoro" ? "Kokoro neural voice" : "macOS say").catch((e) => onError(e.message))}
          options={[
            { value: "kokoro", label: "Kokoro · local neural" },
            { value: "say", label: "macOS say" },
          ]}
        />
        <p className="mt-1.5 text-xs text-fg-3">
          {engine === "kokoro"
            ? "Kokoro-82M runs on this Mac — free, offline, and the closest register to JARVIS. The browser falls back to its own voice while the model loads."
            : "Legacy engine: the Mac speaks notifications with say -v, and the browser uses its closest en-GB voice."}
        </p>
      </div>

      {/* Model status */}
      {engine === "kokoro" && (
        <StatusLine status={status} err={statusErr} preloading={preloading} onPreload={preload} />
      )}

      {/* Voice picker */}
      <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
        {engine === "kokoro" ? (
          <div>
            <Label>Kokoro voice</Label>
            {voicesErr && !voices ? (
              <p className="text-xs text-fg"><span className="text-signal">[FAILED]</span> Voice list unavailable: {voicesErr}</p>
            ) : (
              <Select value={kokoroVoice} onChange={(e) => setKokoroVoice(e.target.value)} aria-label="Kokoro voice" disabled={!voices}>
                {!voices && <option value={kokoroVoice}>Loading voices…</option>}
                {groupedVoices.gb.length > 0 && (
                  <optgroup label="British">
                    {groupedVoices.gb.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.label}
                      </option>
                    ))}
                  </optgroup>
                )}
                {groupedVoices.rest.length > 0 && (
                  <optgroup label="Other">
                    {groupedVoices.rest.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.label}
                      </option>
                    ))}
                  </optgroup>
                )}
              </Select>
            )}
          </div>
        ) : (
          <div>
            <Label>macOS voice name</Label>
            <Input value={sayVoice} onChange={(e) => setSayVoice(e.target.value)} list="say-voice-names" placeholder="Daniel" aria-label="macOS voice name" />
            <datalist id="say-voice-names">
              {Array.from(new Set(["Daniel", "Serena", "Oliver", "Kate", ...browserVoices])).map((v) => (
                <option key={v} value={v} />
              ))}
            </datalist>
          </div>
        )}
        <div className="flex gap-2">
          <Button
            variant="ghost"
            onClick={preview}
            disabled={!speechOutputSupported()}
            title={speaking ? "Stop preview" : "Preview this voice"}
            className="flex items-center gap-1.5"
           aria-label={speaking ? "Stop preview" : "Preview this voice"}>
            {speaking ? <Square size={16} strokeWidth={1.5} /> : <Play size={16} strokeWidth={1.5} />}
            {speaking ? "Stop" : "Preview"}
          </Button>
          <AsyncButton
            disabled={engine === "kokoro" ? !kokoroDirty : !sayDirty}
            onClick={() => (engine === "kokoro" ? save({ kokoroVoice }, "Voice saved") : save({ voice: sayVoice.trim() }, "Voice saved"))}
            onError={onError}
          >
            Save
          </AsyncButton>
        </div>
      </div>

      {/* Speed */}
      <div className="mt-4">
        <div className="flex items-center justify-between">
          <Label>Speed</Label>
          <span className="mono text-xs text-fg-2">{speed.toFixed(2)}×</span>
        </div>
        <input
          type="range"
          min={0.5}
          max={1.5}
          step={0.05}
          value={speed}
          aria-label="Speech speed"
          aria-valuemin={0.5}
          aria-valuemax={1.5}
          aria-valuenow={speed}
          onChange={(e) => setSpeed(Number(e.target.value))}
          onPointerUp={() => speedDirty && save({ speed }, `Speed ${speed.toFixed(2)}×`).catch((e) => onError(e.message))}
          onKeyUp={(e) => {
            if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(e.key) && speedDirty)
              save({ speed }, `Speed ${speed.toFixed(2)}×`).catch((err) => onError(err.message));
          }}
          className="mt-1 h-2 w-full cursor-pointer appearance-none bg-bg-1"
        />
        <div className="mt-1 flex justify-between text-[11px] text-fg-3">
          <span>0.5× slower</span>
          <span>0.95× default</span>
          <span>1.5× faster</span>
        </div>
      </div>
    </Card>
  );
}

function StatusLine({
  status,
  err,
  preloading,
  onPreload,
}: {
  status: VoiceStatus | null;
  err: string | null;
  preloading: boolean;
  onPreload: () => void;
}) {
  let icon: React.ReactNode;
  let text: string;
  let tone: string;
  let action: React.ReactNode = null;
  if (err && !status) {
    icon = <AlertTriangle size={16} strokeWidth={1.5} />;
    text = `Model status unavailable: ${err}`;
    tone = "text-fg border-signal";
  } else if (!status) {
    icon = <Loader2 size={16} strokeWidth={1.5} className="animate-spin" />;
    text = "Checking model…";
    tone = "text-fg-2 border-rule bg-bg-1";
  } else if (status.ready) {
    icon = <CheckCircle2 size={16} strokeWidth={1.5} />;
    text = `Model ready${status.detail ? ` · ${status.detail}` : ""}`;
    tone = "text-fg-2 border-rule-strong bg-bg-1";
  } else if (status.loading || preloading) {
    icon = <Loader2 size={16} strokeWidth={1.5} className="animate-spin" />;
    text = status.detail || "Loading Kokoro-82M (first run downloads ~90 MB)…";
    tone = "text-fg-2 border-rule-strong bg-bg-1";
  } else if (status.detail && /error|fail/i.test(status.detail)) {
    icon = <AlertTriangle size={16} strokeWidth={1.5} />;
    text = status.detail;
    tone = "text-fg border-signal";
    action = (
      <Button variant="ghost" size="sm" onClick={onPreload} className="flex items-center gap-1">
        <Download size={16} strokeWidth={1.5} /> Retry
      </Button>
    );
  } else {
    icon = <Download size={16} strokeWidth={1.5} />;
    text = status.detail || "Model not loaded yet.";
    tone = "text-fg-2 border-rule bg-bg-1";
    action = (
      <Button variant="ghost" size="sm" onClick={onPreload} className="flex items-center gap-1">
        <Download size={16} strokeWidth={1.5} /> Preload
      </Button>
    );
  }
  return (
    <div role="status" aria-live="polite" className={cn("flex items-center justify-between gap-2 border px-3 py-2 text-xs", tone)}>
      <span className="flex min-w-0 items-center gap-2">
        {icon}
        <span className="truncate">{text}</span>
      </span>
      {action}
    </div>
  );
}
