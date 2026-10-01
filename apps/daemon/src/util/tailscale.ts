const TAILSCALE_BINS = ["/usr/local/bin/tailscale", "tailscale"];
const TIMEOUT_MS = 2500;
const CACHE_MS = 60_000;

let cached: { at: number; url: string | null } | null = null;

/** Returns the https tailnet URL for this machine (e.g.
 *  https://mac.tailnet.ts.net/) or null if Tailscale isn't available.
 *  The Tailscale CLI on this Mac is a shell wrapper that blocks indefinitely when
 *  the app is not running, so the probe is raced against a hard deadline (and the
 *  result cached) — /api/system must never hang on it. */
export async function getTailscaleUrl(): Promise<string | null> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.url;
  const url = await probe();
  cached = { at: Date.now(), url };
  return url;
}

async function probe(): Promise<string | null> {
  for (const bin of TAILSCALE_BINS) {
    let proc: ReturnType<typeof Bun.spawn> | null = null;
    try {
      proc = Bun.spawn([bin, "status", "--json"], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
      const out = await Promise.race([
        new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), TIMEOUT_MS)),
      ]);
      if (out === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        continue;
      }
      const j = JSON.parse(out);
      const dns: string | undefined = j?.Self?.DNSName;
      if (!dns) return null;
      return `https://${dns.replace(/\.$/, "")}/`;
    } catch {
      /* try next candidate */
    }
  }
  return null;
}
