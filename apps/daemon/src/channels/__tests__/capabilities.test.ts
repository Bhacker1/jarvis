import { describe, expect, test } from "bun:test";
import { defaultCapabilities, normalizeCapabilities, PLAIN_CAPABILITIES, WEB_CAPABILITIES } from "../capabilities";

describe("channel capability defaults", () => {
  test("web and the pulse/protocol pseudo-channels render like the web UI", () => {
    for (const id of ["web", "pulse", "protocol", "WEB", ""]) {
      expect(defaultCapabilities(id)).toEqual({ markdown: "full", maxLength: 20000, images: true, inbound: true });
    }
    expect(defaultCapabilities(undefined)).toEqual(WEB_CAPABILITIES);
  });

  test("unknown channels fall back to plain text, notify-only", () => {
    const caps = defaultCapabilities("carrier-pigeon");
    expect(caps.markdown).toBe("none");
    expect(caps.images).toBe(false);
    expect(caps.inbound).toBe(false);
    expect(caps).toEqual(PLAIN_CAPABILITIES);
  });

  test("defaults are copies, never the shared constant", () => {
    const a = defaultCapabilities("web");
    a.maxLength = 1;
    expect(WEB_CAPABILITIES.maxLength).toBe(20000);
  });

  test("normalizeCapabilities fills bad or missing fields from the fallback", () => {
    expect(normalizeCapabilities({ markdown: "light" }, PLAIN_CAPABILITIES)).toEqual({ markdown: "light", maxLength: 4000, images: false, inbound: false });
    expect(normalizeCapabilities({ maxLength: -5, images: true } as never, WEB_CAPABILITIES)).toEqual({ markdown: "full", maxLength: 20000, images: true, inbound: true });
    expect(normalizeCapabilities(null, WEB_CAPABILITIES)).toEqual(WEB_CAPABILITIES);
  });
});
