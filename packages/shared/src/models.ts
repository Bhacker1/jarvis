// Single source of truth for Claude model IDs. Every other file (daemon defaults, the
// provider, control-center dropdowns) imports from here; a test fails if a `claude-…`
// model literal appears anywhere else outside tests.

export type ModelTier = "frontier" | "best" | "balanced" | "fast";

export interface ModelInfo {
  /** API model id, e.g. "claude-opus-5-5". */
  id: string;
  /** Human label for dropdowns. */
  label: string;
  tier: ModelTier;
  /** Accepts `output_config.effort` / adaptive thinking. */
  supportsEffort: boolean;
  /** Accepts the server-side refusal `fallbacks` parameter (Haiku has none). */
  supportsFallbacks: boolean;
  /** One line for pickers: what choosing this model costs or buys. */
  note: string;
}

export const MODEL_CATALOG: readonly ModelInfo[] = [
  { id: "claude-fable-5-2", label: "Fable 5.2", tier: "frontier", supportsEffort: true, supportsFallbacks: true, note: "most capable; slowest and heaviest on usage" },
  { id: "claude-opus-5-5", label: "Opus 5.5", tier: "best", supportsEffort: true, supportsFallbacks: true, note: "strong all-rounder at about half of Fable's usage" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5", tier: "balanced", supportsEffort: true, supportsFallbacks: true, note: "quick and light; good for everyday chat and pulses" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5", tier: "fast", supportsEffort: true, supportsFallbacks: false, note: "fastest and cheapest; summaries, acks, extraction" },
  { id: "claude-haiku-4-5", label: "Haiku 4.5", tier: "fast", supportsEffort: false, supportsFallbacks: false, note: "previous fast model" },
] as const;

/** Main agent model (settings `agent.model`). */
export const DEFAULT_MODEL = "claude-opus-5-5";
/** Utility model (settings `agent.fastModel`, acks, reports, memory). */
export const DEFAULT_FAST_MODEL = "claude-haiku-5-5";
/** Pulse turns (settings `pulse.model`): a cheaper Sonnet-class model; the owner may pick Opus. */
export const DEFAULT_PULSE_MODEL = "claude-sonnet-5-5";

/** Picker text for a model: "Fable 5.2 — most capable; slowest and heaviest on usage". Ids outside the catalog are shown as they are. */
export function modelOptionLabel(id: string): string {
  const m = findModel(id);
  return m ? `${m.label} — ${m.note}` : id;
}

/** Catalog entry for an id, or undefined for ids not in the catalog. */
export function findModel(id: string): ModelInfo | undefined {
  const m = id.trim().toLowerCase();
  return MODEL_CATALOG.find((x) => x.id === m);
}
