// Alias normalisation + validation, and template resolution across steps (pure).
import { describe, expect, test } from "bun:test";
import { ProtocolValidationError, describeTrigger, normalizeDefinition, normalizeTrigger, parseDefinition, parseTrigger } from "../normalize";
import { buildScope, flattenToolResult, resolveStepInput } from "../runner";

describe("normalize + parse definitions", () => {
  test("model-style script {code, timeoutSec} → wire {source, timeoutMs}", () => {
    const def = parseDefinition({ code: "console.log(1)", timeoutSec: 30 }, "script");
    expect(def.kind).toBe("script");
    if (def.kind === "script") {
      expect(def.source).toBe("console.log(1)");
      expect(def.timeoutMs).toBe(30_000);
    }
    // wire shape passes through
    const wire = parseDefinition({ kind: "script", source: "x", timeoutMs: 5000 });
    expect(wire).toEqual({ kind: "script", source: "x", timeoutMs: 5000 });
  });

  test("toolchain without kind is inferred; agent string shorthand expands; duplicate ids rejected", () => {
    const def = parseDefinition({ steps: [{ id: "a", tool: "weather_current", input: { place: "X" } }, { id: "b", agent: "summarise {{steps.a.output}}" }] });
    expect(def.kind).toBe("toolchain");
    if (def.kind === "toolchain") {
      expect(def.steps).toHaveLength(2);
      expect((def.steps[0] as { onError: string }).onError).toBe("stop");
      expect((def.steps[1] as { agent: { goal: string } }).agent.goal).toContain("steps.a.output");
    }
    expect(() => parseDefinition({ steps: [{ id: "a", tool: "x" }, { id: "a", tool: "y" }] })).toThrow(ProtocolValidationError);
    expect(() => parseDefinition({ steps: [] })).toThrow(ProtocolValidationError);
    expect(() => parseDefinition({ kind: "script" })).toThrow(ProtocolValidationError);
    expect(normalizeDefinition("nope")).toBe("nope");
  });

  test("an unambiguous shape beats the kind hint, so an update can change kind", () => {
    const def = parseDefinition({ code: "console.log(2)" }, "toolchain");
    expect(def.kind).toBe("script");
    const chain = parseDefinition({ steps: [{ id: "a", tool: "x" }] }, "script");
    expect(chain.kind).toBe("toolchain");
    // explicit kind still wins, the hint still breaks a tie
    expect(() => parseDefinition({ kind: "toolchain", code: "x" }, "script")).toThrow(ProtocolValidationError);
    expect(parseDefinition({ steps: [{ id: "a", tool: "x" }], source: "x" }, "script").kind).toBe("script");
  });
});

describe("normalize + parse triggers", () => {
  test("aliases: cron→expr, everyMinutes→everyMs, undefined→manual", () => {
    expect(parseTrigger(undefined)).toEqual({ type: "manual" });
    expect(parseTrigger({ type: "cron", cron: "0 8 * * 1-5" })).toEqual({ type: "cron", expr: "0 8 * * 1-5" });
    expect(parseTrigger({ type: "interval", everyMinutes: 15 })).toEqual({ type: "interval", everyMs: 900_000 });
    expect(parseTrigger({ type: "event", eventType: "gmail.*", filter: { important: true } })).toEqual({ type: "event", eventType: "gmail.*", filter: { important: true } });
    // stray fields from a model mixing trigger kinds are dropped
    expect(normalizeTrigger({ type: "manual", cron: "* * * * *" })).toEqual({ type: "manual" });
    expect(parseTrigger({ type: "cron", cron: "0 8 * * 1-5", everyMinutes: 5 })).toEqual({ type: "cron", expr: "0 8 * * 1-5" });
  });

  test("invalid cron / too-short interval are rejected with issues", () => {
    try {
      parseTrigger({ type: "cron", expr: "99 8 * * *" });
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(ProtocolValidationError);
      expect((e as ProtocolValidationError).issues[0]?.path).toBe("trigger.expr");
    }
    expect(() => parseTrigger({ type: "interval", everyMinutes: 0.5 })).toThrow(ProtocolValidationError);
    expect(() => parseTrigger({ type: "event" })).toThrow(ProtocolValidationError);
  });

  test("describeTrigger", () => {
    expect(describeTrigger({ type: "manual" })).toBe("manual");
    expect(describeTrigger({ type: "cron", expr: "0 8 * * *" })).toBe("cron 0 8 * * *");
    expect(describeTrigger({ type: "interval", everyMs: 7_200_000 })).toBe("every 2 h");
    expect(describeTrigger({ type: "interval", everyMs: 900_000 })).toBe("every 15 min");
    expect(describeTrigger({ type: "event", eventType: "gmail.*", filter: { a: 1 } })).toBe("on event gmail.* (filtered)");
  });
});

describe("template resolution across steps", () => {
  test("{{steps.<id>.output}}, nested json, {{event.*}} and {{now}} resolve; unknown → empty", () => {
    const now = new Date("2026-01-01T09:00:00Z");
    const scope = buildScope(
      {
        fetch: { output: "42 degrees", json: { temp: 42, wind: { kph: 10 } } },
        list: { output: "[1,2]", json: [1, 2] },
      },
      { type: "gmail.new", data: { from: "bob@acme.com", subject: "Hi" } },
      now,
      { id: "p1", name: "Weather" },
    );
    const input = resolveStepInput(
      {
        text: "Temp: {{steps.fetch.output}} from {{event.data.from}} at {{now}}",
        temp: "{{steps.fetch.json.temp}}",
        wind: "{{steps.fetch.json.wind}}",
        items: "{{steps.list.json}}",
        missing: "{{steps.nope.output}}",
        nested: { subject: "Re: {{event.data.subject}}", protocol: "{{protocol.name}}" },
        untouched: 5,
      },
      scope,
    ) as Record<string, unknown>;
    expect(input.text).toBe("Temp: 42 degrees from bob@acme.com at 2026-01-01T09:00:00.000Z");
    expect(input.temp).toBe(42); // single placeholder keeps the type
    expect(input.wind).toEqual({ kph: 10 });
    expect(input.items).toEqual([1, 2]);
    expect(input.missing).toBe("");
    expect(input.nested).toEqual({ subject: "Re: Hi", protocol: "Weather" });
    expect(input.untouched).toBe(5);
  });

  test("flattenToolResult joins text + json blocks and exposes the first json value", () => {
    const flat = flattenToolResult({ content: [{ type: "text", text: "a" }, { type: "json", value: { x: 1 } }, { type: "image", mediaType: "image/png", dataBase64: "" }] });
    expect(flat.text).toBe('a\n{"x":1}\n[image]');
    expect(flat.json).toEqual({ x: 1 });
    expect(flattenToolResult(null)).toEqual({ text: "", json: undefined });
  });
});
