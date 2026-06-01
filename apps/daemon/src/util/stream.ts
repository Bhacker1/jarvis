/** Split a byte stream into newline-delimited strings, with a buffer cap. */
export async function* readLines(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        yield buf.slice(0, idx);
        buf = buf.slice(idx + 1);
      }
      if (buf.length > 8_000_000) {
        yield buf;
        buf = "";
      }
    }
    if (buf.trim()) yield buf;
  } finally {
    reader.releaseLock();
  }
}

/** Drain a stream fully (no FD leak) but keep at most `maxBytes` in memory. */
export async function readCapped(stream: ReadableStream<Uint8Array>, maxBytes = 131_072): Promise<string> {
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
