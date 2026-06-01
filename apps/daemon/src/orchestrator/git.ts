/** Drain a stream fully (no FD leak) but keep at most `maxBytes` in memory. */
async function drainCapped(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (out.length < maxBytes) out += dec.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return out.length > maxBytes ? out.slice(0, maxBytes) : out;
}

/** Thin wrapper around the git CLI using Bun.spawn, with bounded buffering. */
export async function git(
  cwd: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    drainCapped(proc.stdout as ReadableStream<Uint8Array>, 16_000_000),
    drainCapped(proc.stderr as ReadableStream<Uint8Array>, 65_536),
  ]);
  const code = await proc.exited;
  return { code, stdout, stderr };
}

export async function gitOk(cwd: string, args: string[]): Promise<string> {
  const r = await git(cwd, args);
  if (r.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  }
  return r.stdout;
}
