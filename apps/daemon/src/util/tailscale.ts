const TAILSCALE_BINS = ["/usr/local/bin/tailscale", "tailscale"];

/** Returns the https tailnet URL for this machine (e.g.
 *  https://mac.tailnet.ts.net/) or null if Tailscale isn't available. */
export async function getTailscaleUrl(): Promise<string | null> {
  for (const bin of TAILSCALE_BINS) {
    try {
      const proc = Bun.spawn([bin, "status", "--json"], {
        stdout: "pipe",
        stderr: "ignore",
      });
      // The Tailscale CLI blocks indefinitely when the app is not running; never let
      // /api/system hang on it.
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
      }, 3000);
      const out = await new Response(proc.stdout).text();
      await proc.exited;
      clearTimeout(timer);
      if (proc.exitCode !== 0) continue;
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
