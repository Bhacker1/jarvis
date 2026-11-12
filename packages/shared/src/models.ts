// Single source of truth for Claude model IDs. Every other file (daemon defaults, the
// provider, control-center dropdowns) imports from here; a test fails if a `claude-…`
// model literal appears anywhere else outside tests.

export type ModelTier = "best" | "balanced" | "fast";

export interface ModelInfo {
  /** API model id, e.g. "claude-opus-5-5". */
  id: string;
  /** Human label for dropdowns. */
  label: string;
  tier: ModelTier;
  /** Accepts `output_config.effort` / adaptive thinking / server-side fallbacks. */
  supportsEffort: boolean;
}

export const MODEL_CATALOG: readonly ModelInfo[] = [
  { id: "claude-opus-5-5", label: "Opus 5.5", tier: "best", supportsEffort: true },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5", tier: "balanced", supportsEffort: true },
  { id: "claude-haiku-4-5", label: "Haiku 4.5", tier: "fast", supportsEffort: false },
] as const;

/** Main agent model (settings `agent.model`). */
export const DEFAULT_MODEL = "claude-opus-5-5";
/** Utility model (settings `agent.fastModel`, acks, reports, memory). */
export const DEFAULT_FAST_MODEL = "claude-haiku-4-5";
/** Pulse turns (settings `pulse.model`): a cheaper Sonnet-class model; the owner may pick Opus. */
export const DEFAULT_PULSE_MODEL = "claude-sonnet-5-5";

/** Catalog entry for an id, or undefined for ids not in the catalog. */
export function findModel(id: string): ModelInfo | undefined {
  const m = id.trim().toLowerCase();
  return MODEL_CATALOG.find((x) => x.id === m);
}
