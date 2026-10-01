import { describe, expect, test } from "bun:test";
import { getPath, parsePath, placeholders, render, renderDeep } from "../util/template";

const scope = {
  steps: {
    fetch: { output: { title: "Hello", items: [1, 2, 3], nested: { deep: true } } },
    summarise: { output: "A short summary" },
    count: { output: 42 },
  },
  event: { type: "gmail.new", title: "Invoice", data: { from: "jen@example.com", tags: ["a", "b"] } },
  now: "2026-10-01T09:00:00.000Z",
};

describe("render", () => {
  test("substitutes step outputs and event paths", () => {
    expect(render("Summary: {{steps.summarise.output}}", scope)).toBe("Summary: A short summary");
    expect(render("From {{event.data.from}} re {{event.title}}", scope)).toBe("From jen@example.com re Invoice");
    expect(render("n={{steps.count.output}}", scope)).toBe("n=42");
  });

  test("objects and arrays are JSON-stringified", () => {
    expect(render("{{steps.fetch.output}}", scope)).toBe('{"title":"Hello","items":[1,2,3],"nested":{"deep":true}}');
    expect(render("{{event.data.tags}}", scope)).toBe('["a","b"]');
  });

  test("{{now}} uses scope.now or the current time", () => {
    expect(render("at {{now}}", scope)).toBe("at 2026-10-01T09:00:00.000Z");
    const out = render("{{now}}", {});
    expect(Number.isNaN(Date.parse(out))).toBe(false);
    expect(render("{{ now }}", { now: new Date("2026-01-01T00:00:00Z") })).toBe("2026-01-01T00:00:00.000Z");
  });

  test("missing paths become empty strings, never throw", () => {
    expect(render("[{{steps.nope.output}}]", scope)).toBe("[]");
    expect(render("[{{event.data.from.x.y}}]", scope)).toBe("[]");
    expect(render("[{{}}]", scope)).toBe("[]");
    expect(render("[{{now.oops}}]", scope)).toBe("[]");
    expect(render("plain text", scope)).toBe("plain text");
  });

  test("array indexing and bracket keys", () => {
    expect(render("{{steps.fetch.output.items[1]}}", scope)).toBe("2");
    expect(render("{{steps.fetch.output.items.2}}", scope)).toBe("3");
    expect(render("{{steps.fetch.output.items[-1]}}", scope)).toBe("3");
    expect(render('{{event["data"].tags[0]}}', scope)).toBe("a");
  });

  test("whitespace inside braces is tolerated", () => {
    expect(render("{{  steps.summarise.output  }}", scope)).toBe("A short summary");
  });

  test("prototype pollution paths resolve to nothing", () => {
    expect(render("{{steps.__proto__}}", scope)).toBe("");
    expect(render("{{constructor.prototype}}", scope)).toBe("");
    expect(getPath({}, ["constructor"])).toBeUndefined();
  });
});

describe("renderDeep", () => {
  test("renders every string in nested inputs and preserves types for single placeholders", () => {
    const input = {
      subject: "Re: {{event.title}}",
      body: ["{{steps.summarise.output}}", "static"],
      meta: { count: "{{steps.count.output}}", payload: "{{steps.fetch.output}}", flag: true, n: 7 },
    };
    const out = renderDeep<unknown>(input, scope);
    expect(out).toEqual({
      subject: "Re: Invoice",
      body: ["A short summary", "static"],
      meta: { count: 42, payload: { title: "Hello", items: [1, 2, 3], nested: { deep: true } }, flag: true, n: 7 },
    });
    // original untouched
    expect(input.meta.count).toBe("{{steps.count.output}}");
  });

  test("preserveTypes:false always yields strings", () => {
    expect(renderDeep({ a: "{{steps.count.output}}" }, scope, { preserveTypes: false })).toEqual({ a: "42" });
  });

  test("missing single placeholder → empty string, not undefined", () => {
    expect(renderDeep({ a: "{{steps.missing.output}}" }, scope)).toEqual({ a: "" });
  });

  test("non-object values pass through", () => {
    expect(renderDeep(5, scope)).toBe(5);
    expect(renderDeep(null, scope)).toBeNull();
    expect(renderDeep("{{event.type}}", scope)).toBe("gmail.new");
  });
});

describe("parsePath / placeholders", () => {
  test("parsePath handles dots, brackets and quotes", () => {
    expect(parsePath("a.b[0].c")).toEqual(["a", "b", "0", "c"]);
    expect(parsePath('a["x y"].z')).toEqual(["a", "x y", "z"]);
    expect(parsePath("")).toBeNull();
    expect(parsePath("a[unclosed")).toBeNull();
  });

  test("placeholders lists distinct expressions", () => {
    expect(placeholders("{{a}} {{ b.c }} {{a}}")).toEqual(["a", "b.c"]);
  });
});
