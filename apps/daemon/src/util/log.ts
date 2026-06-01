function stamp() {
  return new Date().toISOString();
}
export const log = (...a: unknown[]) => console.log(`[jarvis ${stamp()}]`, ...a);
export const warn = (...a: unknown[]) => console.warn(`[jarvis ${stamp()}]`, ...a);
export const err = (...a: unknown[]) => console.error(`[jarvis ${stamp()}]`, ...a);
