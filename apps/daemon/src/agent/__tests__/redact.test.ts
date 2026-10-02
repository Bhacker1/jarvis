import { describe, expect, test } from "bun:test";
import { redactToolInput } from "../redact";

describe("redactToolInput", () => {
  test("masks secret-looking keys and every value of env/headers maps", () => {
    const out = redactToolInput({
      name: "probe",
      command: "node server.js",
      env: { PROBE_TOKEN: "supersecretvalue", HARMLESS: "also-hidden" },
      headers: { Authorization: "Bearer abc", Accept: "application/json" },
      apiKey: "sk-live",
      nested: [{ password: "p", keep: 1 }],
    }) as Record<string, any>;
    expect(out.name).toBe("probe");
    expect(out.command).toBe("node server.js");
    expect(out.env).toEqual({ PROBE_TOKEN: "•••", HARMLESS: "•••" });
    expect(out.headers).toEqual({ Authorization: "•••", Accept: "•••" });
    expect(out.apiKey).toBe("•••");
    expect(out.nested[0]).toEqual({ password: "•••", keep: 1 });
  });

  test("leaves primitives and non-secret shapes untouched", () => {
    expect(redactToolInput("x")).toBe("x");
    expect(redactToolInput(null)).toBeNull();
    expect(redactToolInput({ path: "/tmp/a", n: 2 })).toEqual({ path: "/tmp/a", n: 2 });
  });
});
