// Mark II status registry: small pluggable getters so `/api/system` can report
// provider readiness and connector counts without this module importing the
// provider or the connector registry (other agents wire those at boot).
import type { ProviderInfo } from "@jarvis/shared";

export const MK2_VERSION = "2.0.0";

export type ProviderInfoGetter = () => ProviderInfo | Promise<ProviderInfo>;
export type ConnectorStatsGetter = () => { ready: number; total: number } | Promise<{ ready: number; total: number }>;

export const NO_PROVIDER_INFO: ProviderInfo = {
  id: "none",
  label: "No provider configured",
  ready: false,
  detail:
    "Paste an Anthropic API key in Settings → Provider (stored encrypted), or log in with the `claude` CLI; the daemon falls back to it automatically.",
};

let providerGetter: ProviderInfoGetter | null = null;
let connectorStatsGetter: ConnectorStatsGetter | null = null;

/** Registered by the agent-service at boot once `selectProvider()` has run. */
export function setProviderInfoGetter(fn: ProviderInfoGetter | null) {
  providerGetter = fn;
}

/** Registered by the connector registry at boot. */
export function setConnectorStatsGetter(fn: ConnectorStatsGetter | null) {
  connectorStatsGetter = fn;
}

/** Never throws; falls back to "no provider" when unset or on error. */
export async function getProviderInfo(): Promise<ProviderInfo> {
  if (!providerGetter) return NO_PROVIDER_INFO;
  try {
    const info = await providerGetter();
    return info ?? NO_PROVIDER_INFO;
  } catch (e) {
    return { id: "none", label: "Provider error", ready: false, detail: (e as Error).message };
  }
}

/** Never throws; `{0,0}` when nothing is registered yet. */
export async function getConnectorStats(): Promise<{ ready: number; total: number }> {
  if (!connectorStatsGetter) return { ready: 0, total: 0 };
  try {
    const s = await connectorStatsGetter();
    return { ready: Math.max(0, s?.ready ?? 0), total: Math.max(0, s?.total ?? 0) };
  } catch {
    return { ready: 0, total: 0 };
  }
}
