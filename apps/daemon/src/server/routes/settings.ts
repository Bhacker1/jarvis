// `/api/settings` — Mark I keys (concurrency, defaultModel, defaultPermissionMode,
// briefingHour) plus the Mark II surface (MK2-SPEC §11): provider, Anthropic API
// key (write-only, masked on read), agent model/effort, persona, voice, pulse,
// shell allowlist, approvals timeout, timezone. Flat dotted keys in `settings`.
import { Hono } from "hono";
import { z } from "zod";
import { DEFAULT_FAST_MODEL, DEFAULT_MODEL, DEFAULT_PULSE_MODEL } from "@jarvis/shared";
import { DEFAULT_CORE_TOOLS } from "../../agent/core-tools";
import { BLAND_DEFAULT_VOICE } from "../../calls/bland";
import { DEFAULT_CONCURRENCY } from "../../config";
import * as repo from "../../db/repo";
import { getSecret, setSecret } from "../../secrets";
import { warn } from "../../util/log";
import { DEFAULT_STT_MODEL_ID } from "../../voice/stt";
import { DEFAULT_KOKORO_VOICE, DEFAULT_SPEED, SPEED_MAX, SPEED_MIN, isKokoroVoice } from "../../voice/voices";

const r = new Hono();

// ---------------------------------------------------------------------------
// defaults + schema
// ---------------------------------------------------------------------------

export const ANTHROPIC_KEY_SECRET = "anthropic.apiKey";

function systemTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export const MK2_SETTING_DEFAULTS = {
  "provider.preferred": "auto" as "auto" | "anthropic" | "claude-cli",
  "agent.model": DEFAULT_MODEL as string,
  "agent.fastModel": DEFAULT_FAST_MODEL as string,
  "agent.effort": "medium" as "low" | "medium" | "high" | "xhigh" | "max",
  "agent.maxIterations": 40,
  /** Tools whose schemas load up front (claude-cli); every other tool is found on demand via ToolSearch. ["*"] = load all. */
  "agent.coreTools": [...DEFAULT_CORE_TOOLS] as string[],
  /** Compact/summarise a conversation once its context passes this many tokens. */
  "agent.compactAtTokens": 120_000,
  "persona.address": "sir",
  "voice.enabled": false,
  "voice.engine": "kokoro" as "kokoro" | "say",
  "voice.voice": "Daniel",
  "voice.kokoroVoice": DEFAULT_KOKORO_VOICE,
  "voice.speed": DEFAULT_SPEED,
  "voice.sttModel": DEFAULT_STT_MODEL_ID,
  /** Kokoro weights: "fp16" ≈ 2× faster synthesis on Apple Silicon (one-time 163 MB download); "q8" = default. */
  "voice.kokoroDtype": "q8" as "q8" | "fp16",
  "telegram.transcribeVoice": true,
  "telegram.voiceReplies": "mirror" as "off" | "mirror" | "always",
  "telegram.voiceOnly": false,
  /** Which model answers a spoken message's fast first pass: "fast" = agent.fastModel, "main" = agent.model
   *  (slower), "off" = no fast pass (every voice note takes the normal full turn). */
  "telegram.voiceTurn.model": "fast" as "fast" | "main" | "off",
  /** Thinking effort of that fast pass. */
  "telegram.voiceTurn.effort": "low" as "low" | "medium" | "high" | "xhigh" | "max",
  /** Spoken replies: "auto" = a short lead note first, the rest follows (up to 3 notes); "single" = always one note. */
  "telegram.voiceTurn.chunking": "auto" as "auto" | "single",
  "pulse.intervalMin": 30,
  "pulse.debounceSec": 20,
  "pulse.quietStart": "23:00",
  "pulse.quietEnd": "07:30",
  "pulse.channels": ["web", "macos-notify", "push"] as string[],
  /** Pulse turns: a cheaper Sonnet-class model by default (owner may choose Opus). null → default. */
  "pulse.model": DEFAULT_PULSE_MODEL as string | null,
  "shell.allow": ["^(ls|cat|git status|git log|pwd|whoami|date|df|du|uptime)\\b"] as string[],
  "approvals.timeoutMin": 30,
  // Calls (MK2-API "Calls"). Backends: the free `pwa` ring and `bland` (real phone
  // calls through Bland.ai; "auto" uses it once the bland.apiKey secret is set).
  // The Twilio-related fields are accepted and stored but unused until that backend lands.
  "calls.enabled": false,
  "calls.backend": "auto" as "auto" | "pwa" | "twilio" | "bland",
  "calls.to": "",
  "calls.from": "",
  "calls.publicBaseUrl": "",
  "calls.voice": "kokoro" as "kokoro" | "twilio",
  "calls.twilioVoice": "Polly.Brian-Neural",
  "calls.maxMinutes": 5,
  "calls.allowDuringQuiet": false,
  "calls.onHighUrgency": true,
  /** The owner's mobile (E.164) — the number the Bland backend dials. */
  "calls.ownerPhone": "+18605108692",
  /** Bland voice id or name (default: the curated British "Oscar", see calls/bland.ts). */
  "calls.bland.voice": BLAND_DEFAULT_VOICE as string,
  /** Hard cap per Bland call; the effective cap is min(calls.maxMinutes, this). */
  "calls.bland.maxMinutes": 2,
  /** Bland calls cost money: at most this many per rolling hour / day (0 = none). */
  "calls.bland.maxPerHour": 3,
  "calls.bland.maxPerDay": 8,
  /** Bland caller id (E.164); "" = Bland's number pool. */
  "calls.bland.from": "",
  timezone: systemTimezone(),
} as const;

type Mk2Key = keyof typeof MK2_SETTING_DEFAULTS;

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const E164 = /^\+[1-9]\d{6,14}$/;
const E164_OR_EMPTY = /^(\+[1-9]\d{6,14})?$/;

const regexString = z.string().min(1).max(500).refine(
  (s) => {
    try {
      new RegExp(s);
      return true;
    } catch {
      return false;
    }
  },
  { message: "invalid regular expression" },
);

const timezoneString = z.string().min(1).max(64).refine(
  (tz) => {
    try {
      Intl.DateTimeFormat(undefined, { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  },
  { message: "unknown IANA timezone" },
);

const modelString = z.string().min(1).max(100).regex(/^[a-z0-9][a-z0-9._:-]*$/i, "model id");
/** Hugging Face repo id ("owner/name"), e.g. onnx-community/whisper-small.en. */
const hfModelString = z.string().min(3).max(120).regex(/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/i, "Hugging Face model id (owner/name)");

/** Validated PUT body. Every field optional; unknown keys are ignored. */
export const SettingsUpdate = z
  .object({
    // Mark I
    concurrency: z.number().int().min(1).max(8).optional(),
    defaultModel: z.string().max(100).nullable().optional(),
    defaultPermissionMode: z.string().max(60).optional(),
    briefingHour: z.number().int().min(0).max(23).optional(),
    // Mark II
    provider: z.object({ preferred: z.enum(["auto", "anthropic", "claude-cli"]).optional() }).optional(),
    anthropic: z
      .object({
        /** Non-empty string stores it; null or "" clears it. Never returned. */
        apiKey: z.string().max(400).nullable().optional(),
      })
      .optional(),
    agent: z
      .object({
        model: modelString.optional(),
        fastModel: modelString.optional(),
        effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
        maxIterations: z.number().int().min(1).max(200).optional(),
        /** Tool names loaded up front ("*" = all, i.e. no deferral). */
        coreTools: z.array(z.string().trim().min(1).max(100).regex(/^(\*|[a-z0-9_.:-]+)$/i, "tool name or *")).max(200).optional(),
        /** Context size (tokens) at which a conversation is compacted. */
        compactAtTokens: z.number().int().min(20_000).max(1_000_000).optional(),
      })
      .optional(),
    persona: z.object({ address: z.string().max(40).optional() }).optional(),
    voice: z
      .object({
        enabled: z.boolean().optional(),
        engine: z.enum(["kokoro", "say"]).optional(),
        /** macOS `say` voice (legacy / fallback). */
        voice: z.string().min(1).max(60).optional(),
        kokoroVoice: z.string().refine(isKokoroVoice, { message: "unknown Kokoro voice id" }).optional(),
        speed: z.number().min(SPEED_MIN).max(SPEED_MAX).optional(),
        /** Whisper model for speech-to-text (voice notes). Loaded on first use. */
        sttModel: hfModelString.optional(),
        /** Kokoro weights: "q8" (default) or "fp16" (≈ 2× faster, 163 MB download; loads in the background while q8 keeps speaking). */
        kokoroDtype: z.enum(["q8", "fp16"]).optional(),
      })
      .optional(),
    telegram: z
      .object({
        /** Transcribe Telegram voice/audio messages locally before handing them to the agent. */
        transcribeVoice: z.boolean().optional(),
        /** Answer with a Kokoro voice note too: never, when the user's message was a voice note, or always. */
        voiceReplies: z.enum(["off", "mirror", "always"]).optional(),
        /** When a voice note goes out, send it instead of the text (text is the fallback if synthesis fails). */
        voiceOnly: z.boolean().optional(),
        /** Spoken-message turns: model + effort of the fast first pass, and how the spoken reply is split into notes. */
        voiceTurn: z
          .object({
            model: z.enum(["fast", "main", "off"]).optional(),
            effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
            chunking: z.enum(["auto", "single"]).optional(),
          })
          .optional(),
      })
      .optional(),
    pulse: z
      .object({
        intervalMin: z.number().int().min(1).max(1440).optional(),
        debounceSec: z.number().int().min(0).max(600).optional(),
        quietStart: z.string().regex(HHMM, "HH:MM").optional(),
        quietEnd: z.string().regex(HHMM, "HH:MM").optional(),
        channels: z.array(z.string().min(1).max(40)).max(20).optional(),
        model: modelString.nullable().optional(),
      })
      .optional(),
    shell: z.object({ allow: z.array(regexString).max(100).optional() }).optional(),
    approvals: z.object({ timeoutMin: z.number().int().min(1).max(1440).optional() }).optional(),
    calls: z
      .object({
        enabled: z.boolean().optional(),
        backend: z.enum(["auto", "pwa", "twilio", "bland"]).optional(),
        /** Owner E.164 number (Twilio backend; "" clears). */
        to: z.string().max(32).regex(E164_OR_EMPTY, "E.164 number like +15551234567").optional(),
        /** Twilio caller id ("" = use twilio.from). */
        from: z.string().max(32).regex(E164_OR_EMPTY, "E.164 number like +15551234567").optional(),
        /** https base reaching this daemon's /hooks/twilio/* ("" = one-way calls only). */
        publicBaseUrl: z.string().max(300).refine((u) => u === "" || /^https:\/\/[^\s/]+(\/.*)?$/.test(u), { message: "https URL" }).optional(),
        voice: z.enum(["kokoro", "twilio"]).optional(),
        twilioVoice: z.string().min(1).max(80).optional(),
        maxMinutes: z.number().int().min(1).max(60).optional(),
        allowDuringQuiet: z.boolean().optional(),
        onHighUrgency: z.boolean().optional(),
        /** The owner's mobile, dialled by the Bland backend (required E.164). */
        ownerPhone: z.string().max(32).regex(E164, "E.164 number like +15551234567").optional(),
        bland: z
          .object({
            voice: z.string().trim().min(1).max(80).optional(),
            maxMinutes: z.number().int().min(1).max(10).optional(),
            maxPerHour: z.number().int().min(0).max(20).optional(),
            maxPerDay: z.number().int().min(0).max(100).optional(),
            /** Caller id ("" = Bland's number pool). */
            from: z.string().max(32).regex(E164_OR_EMPTY, "E.164 number like +15551234567").optional(),
          })
          .optional(),
      })
      .optional(),
    timezone: timezoneString.optional(),
  })
  .passthrough();
export type SettingsUpdate = z.infer<typeof SettingsUpdate>;

// ---------------------------------------------------------------------------
// read
// ---------------------------------------------------------------------------

function get<K extends Mk2Key>(key: K): (typeof MK2_SETTING_DEFAULTS)[K] {
  const v = repo.getSetting<unknown>(key, undefined);
  const def = MK2_SETTING_DEFAULTS[key];
  if (v === undefined || v === null) return def;
  // Guard against a corrupt/legacy value of the wrong primitive type.
  if (def !== null && typeof v !== typeof def) return def;
  if (Array.isArray(def) && !Array.isArray(v)) return def;
  return v as (typeof MK2_SETTING_DEFAULTS)[K];
}

function apiKeyState(): { hasApiKey: boolean; apiKeyLast4: string | null; apiKeySource: "env" | "secret" | null } {
  if (process.env.ANTHROPIC_API_KEY) {
    const k = process.env.ANTHROPIC_API_KEY;
    return { hasApiKey: true, apiKeyLast4: k.slice(-4), apiKeySource: "env" };
  }
  try {
    const k = getSecret(ANTHROPIC_KEY_SECRET);
    if (k && k.length > 0) return { hasApiKey: true, apiKeyLast4: k.slice(-4), apiKeySource: "secret" };
  } catch (e) {
    warn("could not read anthropic.apiKey secret:", (e as Error).message);
  }
  return { hasApiKey: false, apiKeyLast4: null, apiKeySource: null };
}

/** The full settings document returned by GET and PUT. Safe to expose (no secrets). */
export function readSettings() {
  return {
    // Mark I
    concurrency: Number(repo.getSetting("concurrency", DEFAULT_CONCURRENCY)),
    defaultModel: repo.getSetting<string | null>("defaultModel", null),
    defaultPermissionMode: repo.getSetting<string>("defaultPermissionMode", "bypassPermissions"),
    briefingHour: Number(repo.getSetting("briefingHour", 8)),
    // Mark II
    provider: { preferred: get("provider.preferred") },
    anthropic: apiKeyState(),
    agent: {
      model: get("agent.model"),
      fastModel: get("agent.fastModel"),
      effort: get("agent.effort"),
      maxIterations: get("agent.maxIterations"),
      coreTools: get("agent.coreTools"),
      compactAtTokens: get("agent.compactAtTokens"),
    },
    persona: { address: get("persona.address") },
    voice: {
      enabled: get("voice.enabled"),
      engine: get("voice.engine"),
      voice: get("voice.voice"),
      kokoroVoice: get("voice.kokoroVoice"),
      speed: get("voice.speed"),
      sttModel: get("voice.sttModel"),
      kokoroDtype: get("voice.kokoroDtype"),
    },
    telegram: {
      transcribeVoice: get("telegram.transcribeVoice"),
      voiceReplies: get("telegram.voiceReplies"),
      voiceOnly: get("telegram.voiceOnly"),
      voiceTurn: { model: get("telegram.voiceTurn.model"), effort: get("telegram.voiceTurn.effort"), chunking: get("telegram.voiceTurn.chunking") },
    },
    pulse: {
      intervalMin: get("pulse.intervalMin"),
      debounceSec: get("pulse.debounceSec"),
      quietStart: get("pulse.quietStart"),
      quietEnd: get("pulse.quietEnd"),
      channels: get("pulse.channels"),
      model: get("pulse.model"),
    },
    shell: { allow: get("shell.allow") },
    approvals: { timeoutMin: get("approvals.timeoutMin") },
    calls: readCallsSettings(),
    timezone: get("timezone"),
  };
}

/** The nested `calls` settings block (also read by the calls module). */
export interface CallsSettings {
  enabled: boolean;
  backend: "auto" | "pwa" | "twilio" | "bland";
  to: string;
  from: string;
  publicBaseUrl: string;
  voice: "kokoro" | "twilio";
  twilioVoice: string;
  maxMinutes: number;
  allowDuringQuiet: boolean;
  onHighUrgency: boolean;
  ownerPhone: string;
  bland: { voice: string; maxMinutes: number; maxPerHour: number; maxPerDay: number; from: string };
}

export function readCallsSettings(): CallsSettings {
  return {
    enabled: get("calls.enabled"),
    backend: get("calls.backend"),
    to: get("calls.to"),
    from: get("calls.from"),
    publicBaseUrl: get("calls.publicBaseUrl"),
    voice: get("calls.voice"),
    twilioVoice: get("calls.twilioVoice"),
    maxMinutes: get("calls.maxMinutes"),
    allowDuringQuiet: get("calls.allowDuringQuiet"),
    onHighUrgency: get("calls.onHighUrgency"),
    ownerPhone: get("calls.ownerPhone"),
    bland: {
      voice: get("calls.bland.voice"),
      maxMinutes: get("calls.bland.maxMinutes"),
      maxPerHour: get("calls.bland.maxPerHour"),
      maxPerDay: get("calls.bland.maxPerDay"),
      from: get("calls.bland.from"),
    },
  } as CallsSettings;
}
export type SettingsDocument = ReturnType<typeof readSettings>;

// ---------------------------------------------------------------------------
// write
// ---------------------------------------------------------------------------

/** Applies a validated update. Returns the keys that changed. */
export function applySettings(u: SettingsUpdate): string[] {
  const changed: string[] = [];
  const set = (key: string, value: unknown) => {
    repo.setSetting(key, value);
    changed.push(key);
  };

  // Mark I
  if (u.concurrency !== undefined) set("concurrency", u.concurrency);
  if (u.defaultModel !== undefined) set("defaultModel", u.defaultModel);
  if (u.defaultPermissionMode !== undefined) set("defaultPermissionMode", u.defaultPermissionMode);
  if (u.briefingHour !== undefined) set("briefingHour", u.briefingHour);

  // Mark II
  if (u.provider?.preferred !== undefined) set("provider.preferred", u.provider.preferred);
  if (u.anthropic && "apiKey" in u.anthropic) {
    const k = u.anthropic.apiKey;
    // Empty/null clears. The secrets module has no delete, so an empty
    // ciphertext is the documented "unset" state (readers treat "" as absent).
    setSecret(ANTHROPIC_KEY_SECRET, k && k.trim().length > 0 ? k.trim() : "");
    changed.push(ANTHROPIC_KEY_SECRET);
  }
  if (u.agent) {
    if (u.agent.model !== undefined) set("agent.model", u.agent.model);
    if (u.agent.fastModel !== undefined) set("agent.fastModel", u.agent.fastModel);
    if (u.agent.effort !== undefined) set("agent.effort", u.agent.effort);
    if (u.agent.maxIterations !== undefined) set("agent.maxIterations", u.agent.maxIterations);
    if (u.agent.coreTools !== undefined) set("agent.coreTools", Array.from(new Set(u.agent.coreTools.map((n) => n.trim()).filter(Boolean))));
    if (u.agent.compactAtTokens !== undefined) set("agent.compactAtTokens", u.agent.compactAtTokens);
  }
  if (u.persona?.address !== undefined) set("persona.address", u.persona.address.trim());
  if (u.voice) {
    if (u.voice.enabled !== undefined) set("voice.enabled", u.voice.enabled);
    if (u.voice.voice !== undefined) set("voice.voice", u.voice.voice);
    if (u.voice.engine !== undefined) set("voice.engine", u.voice.engine);
    if (u.voice.kokoroVoice !== undefined) set("voice.kokoroVoice", u.voice.kokoroVoice);
    if (u.voice.speed !== undefined) set("voice.speed", u.voice.speed);
    if (u.voice.sttModel !== undefined) set("voice.sttModel", u.voice.sttModel);
    if (u.voice.kokoroDtype !== undefined) set("voice.kokoroDtype", u.voice.kokoroDtype);
  }
  if (u.telegram?.transcribeVoice !== undefined) set("telegram.transcribeVoice", u.telegram.transcribeVoice);
  if (u.telegram?.voiceReplies !== undefined) set("telegram.voiceReplies", u.telegram.voiceReplies);
  if (u.telegram?.voiceOnly !== undefined) set("telegram.voiceOnly", u.telegram.voiceOnly);
  if (u.telegram?.voiceTurn?.model !== undefined) set("telegram.voiceTurn.model", u.telegram.voiceTurn.model);
  if (u.telegram?.voiceTurn?.effort !== undefined) set("telegram.voiceTurn.effort", u.telegram.voiceTurn.effort);
  if (u.telegram?.voiceTurn?.chunking !== undefined) set("telegram.voiceTurn.chunking", u.telegram.voiceTurn.chunking);
  if (u.pulse) {
    if (u.pulse.intervalMin !== undefined) set("pulse.intervalMin", u.pulse.intervalMin);
    if (u.pulse.debounceSec !== undefined) set("pulse.debounceSec", u.pulse.debounceSec);
    if (u.pulse.quietStart !== undefined) set("pulse.quietStart", u.pulse.quietStart);
    if (u.pulse.quietEnd !== undefined) set("pulse.quietEnd", u.pulse.quietEnd);
    if (u.pulse.channels !== undefined) set("pulse.channels", Array.from(new Set(u.pulse.channels)));
    if (u.pulse.model !== undefined) set("pulse.model", u.pulse.model);
  }
  if (u.shell?.allow !== undefined) set("shell.allow", u.shell.allow);
  if (u.approvals?.timeoutMin !== undefined) set("approvals.timeoutMin", u.approvals.timeoutMin);
  if (u.calls) {
    const c = u.calls;
    if (c.enabled !== undefined) set("calls.enabled", c.enabled);
    if (c.backend !== undefined) set("calls.backend", c.backend);
    if (c.to !== undefined) set("calls.to", c.to.trim());
    if (c.from !== undefined) set("calls.from", c.from.trim());
    if (c.publicBaseUrl !== undefined) set("calls.publicBaseUrl", c.publicBaseUrl.trim().replace(/\/+$/, ""));
    if (c.voice !== undefined) set("calls.voice", c.voice);
    if (c.twilioVoice !== undefined) set("calls.twilioVoice", c.twilioVoice.trim());
    if (c.maxMinutes !== undefined) set("calls.maxMinutes", c.maxMinutes);
    if (c.allowDuringQuiet !== undefined) set("calls.allowDuringQuiet", c.allowDuringQuiet);
    if (c.onHighUrgency !== undefined) set("calls.onHighUrgency", c.onHighUrgency);
    if (c.ownerPhone !== undefined) set("calls.ownerPhone", c.ownerPhone);
    if (c.bland?.voice !== undefined) set("calls.bland.voice", c.bland.voice);
    if (c.bland?.maxMinutes !== undefined) set("calls.bland.maxMinutes", c.bland.maxMinutes);
    if (c.bland?.maxPerHour !== undefined) set("calls.bland.maxPerHour", c.bland.maxPerHour);
    if (c.bland?.maxPerDay !== undefined) set("calls.bland.maxPerDay", c.bland.maxPerDay);
    if (c.bland?.from !== undefined) set("calls.bland.from", c.bland.from.trim());
  }
  if (u.timezone !== undefined) set("timezone", u.timezone);
  return changed;
}

// ---------------------------------------------------------------------------
// routes
// ---------------------------------------------------------------------------

r.get("/", (c) => c.json(readSettings()));

r.put("/", async (c) => {
  const raw = await c.req.json().catch(() => null);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return c.json({ error: "body must be a JSON object" }, 400);
  }
  const parsed = SettingsUpdate.safeParse(raw);
  if (!parsed.success) {
    return c.json(
      {
        error: "invalid settings",
        issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      },
      400,
    );
  }
  const changed = applySettings(parsed.data);
  return c.json({ ...readSettings(), changed });
});

export default r;
