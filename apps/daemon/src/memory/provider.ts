// Resolves the model provider the memory module uses for extraction and profile
// regeneration. The agent module exposes `getProvider()`; it also imports this
// module (for buildMemoryContext), so we load it lazily with a dynamic import
// to avoid an eager cycle, and reach for the export defensively so memory CRUD
// keeps working when the provider is `NoneProvider` or not wired yet.
import type { Provider } from "@jarvis/core";
import { hostLog } from "../core/host";

type ProviderGetter = () => Provider | null | undefined;

let override: Provider | null | undefined = undefined;
let warnedNotReady = false;
let getterPromise: Promise<ProviderGetter | null> | null = null;

/** Tests inject a fake provider here; `null` forces the "no provider" path; `undefined` restores lookup. */
export function setProviderForTests(p: Provider | null | undefined): void {
  override = p;
  warnedNotReady = false;
}

async function loadGetter(): Promise<ProviderGetter | null> {
  if (!getterPromise) {
    getterPromise = import("../agent")
      .then((mod) => {
        const g = (mod as unknown as { getProvider?: ProviderGetter }).getProvider;
        return typeof g === "function" ? g : null;
      })
      .catch((e) => {
        hostLog("memory", "debug", "agent module could not be loaded for getProvider()", { error: e });
        getterPromise = null; // retry on the next call
        return null;
      });
  }
  return getterPromise;
}

/** The active provider, or null when none is wired. Never throws. */
export async function resolveProvider(): Promise<Provider | null> {
  if (override !== undefined) return override;
  try {
    const getter = await loadGetter();
    return getter ? (getter() ?? null) : null;
  } catch (e) {
    hostLog("memory", "debug", "agent.getProvider() threw", { error: e });
    return null;
  }
}

/** True when the provider can serve `complete()` (not NoneProvider, reports ready). */
export function isProviderReady(p: Provider | null | undefined): boolean {
  if (!p || p.id === "none") return false;
  try {
    return p.describe().ready !== false;
  } catch {
    return false;
  }
}

/**
 * Returns a usable provider or null. Logs the "not ready" condition once per
 * readiness transition so a keyless daemon does not spam the log on every turn.
 */
export async function readyProvider(purpose: string): Promise<Provider | null> {
  const p = await resolveProvider();
  if (p && isProviderReady(p)) {
    warnedNotReady = false;
    return p;
  }
  if (!warnedNotReady) {
    warnedNotReady = true;
    let detail = "no provider wired";
    try {
      detail = p?.describe().detail ?? detail;
    } catch {
      /* ignore */
    }
    hostLog("memory", "info", `${purpose} skipped: model provider not ready (${detail.slice(0, 160)})`);
  }
  return null;
}
