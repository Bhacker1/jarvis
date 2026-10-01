// Typed provider failure. Providers rethrow every SDK / subprocess error as one of these
// so the agent loop can decide between retry, surface-to-user and give-up without
// knowing which backend is in use.

export type ProviderErrorKind =
  | "auth" // bad/missing credentials — never retry, tell the user how to fix
  | "rate_limit" // 429 — retry after a backoff
  | "api" // 4xx/5xx from the API (status attached); 5xx is retryable
  | "connection" // network / timeout — retryable
  | "aborted" // cancelled via AbortSignal — not an error for the user
  | "cli" // the `claude` binary failed (exit code / unparseable output)
  | "config" // provider not configured (no key, no binary)
  | "unknown";

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly retryable: boolean;
  readonly status?: number;
  readonly cause?: unknown;

  constructor(opts: { kind: ProviderErrorKind; message: string; retryable?: boolean; status?: number; cause?: unknown }) {
    super(opts.message);
    this.name = "ProviderError";
    this.kind = opts.kind;
    this.retryable = opts.retryable ?? false;
    if (opts.status !== undefined) this.status = opts.status;
    if (opts.cause !== undefined) this.cause = opts.cause;
  }

  toJSON() {
    return { name: this.name, kind: this.kind, retryable: this.retryable, status: this.status, message: this.message };
  }
}

export function isProviderError(e: unknown): e is ProviderError {
  return e instanceof ProviderError || (typeof e === "object" && e !== null && (e as { name?: string }).name === "ProviderError");
}

/** Wrap anything thrown into a ProviderError (idempotent). */
export function asProviderError(e: unknown, fallbackKind: ProviderErrorKind = "unknown"): ProviderError {
  if (isProviderError(e)) return e;
  if (e instanceof Error && e.name === "AbortError") {
    return new ProviderError({ kind: "aborted", message: "request aborted", cause: e });
  }
  const message = e instanceof Error ? e.message : typeof e === "string" ? e : "unknown provider failure";
  return new ProviderError({ kind: fallbackKind, message, cause: e });
}
