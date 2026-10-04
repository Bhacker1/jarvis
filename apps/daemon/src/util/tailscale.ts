const TIMEOUT_MS = 2500;
const CACHE_MS = 60_000;

let cached: { at: number; url: string | null } | null = null;

/** Candidate `tailscale` binaries: PATH first (Linux hub: /usr/bin/tailscale from the
 *  official install script; Mac: Homebrew or the app's CLI), then well-known paths. */
export function tailscaleCandidates(which: (name: string) => string | null = (n) => Bun.which(n)): string[] {
  const out: string[] = [];
  const add = (p: string | null | undefined) => {
    if (p && !out.includes(p)) out.push(p);
  };
  add(which("tailscale"));
  add("/usr/bin/tailscale");
  add("/usr/local/bin/tailscale");
  add("/opt/homebrew/bin/tailscale");
  add("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
  return out;
}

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
  for (const bin of tailscaleCandidates()) {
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
