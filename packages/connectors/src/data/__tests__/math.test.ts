import { describe, expect, test } from "bun:test";
import { evaluate, formatNumber, MathError, tokenize } from "../math-eval";

const ev = (s: string) => evaluate(s);

describe("evaluate — precedence and grouping", () => {
  test("basic precedence", () => {
    expect(ev("2 + 3 * 4")).toBe(14);
    expect(ev("(2 + 3) * 4")).toBe(20);
    expect(ev("10 - 4 - 3")).toBe(3); // left assoc
    expect(ev("100 / 10 / 2")).toBe(5);
    expect(ev("2 ^ 3 ^ 2")).toBe(512); // right assoc
    expect(ev("2 ** 10")).toBe(1024);
    expect(ev("7 % 3")).toBe(1);
    expect(ev("7 mod 3")).toBe(1);
  });
  test("unary minus and plus", () => {
    expect(ev("-5")).toBe(-5);
    expect(ev("-5 + 2")).toBe(-3);
    expect(ev("2 * -3")).toBe(-6);
    expect(ev("-(2 + 3)")).toBe(-5);
    expect(ev("-2 ^ 2")).toBe(-4); // conventional: -(2^2)
    expect(ev("(-2) ^ 2")).toBe(4);
    expect(ev("2 - -2")).toBe(4);
    expect(ev("+4")).toBe(4);
    expect(ev("--4")).toBe(4);
  });
  test("nested parentheses and implicit multiplication", () => {
    expect(ev("((1 + 2) * (3 + 4)) / 7")).toBe(3);
    expect(ev("2(3 + 4)")).toBe(14);
    expect(ev("(2)(3)")).toBe(6);
    expect(ev("2pi")).toBeCloseTo(2 * Math.PI, 10);
  });
  test("numbers with separators, decimals, exponents and unicode operators", () => {
    expect(ev("1,234.5 + 0.5")).toBe(1235);
    expect(ev(".5 + .5")).toBe(1);
    expect(ev("1e3 + 1")).toBe(1001);
    expect(ev("6 × 7 ÷ 2 − 1")).toBe(20);
  });
});

describe("evaluate — functions, constants, percent, factorial", () => {
  test("functions", () => {
    expect(ev("sqrt(16)")).toBe(4);
    expect(ev("round(7/3, 2)")).toBe(2.33);
    expect(ev("round(2.5)")).toBe(3);
    expect(ev("floor(-1.5)")).toBe(-2);
    expect(ev("abs(-3) + ceil(1.1)")).toBe(5);
    expect(ev("min(3, 1, 2)")).toBe(1);
    expect(ev("max(3, 1, 2)")).toBe(3);
    expect(ev("avg(2, 4, 6)")).toBe(4);
    expect(ev("sum(1,2,3,4)")).toBe(10);
    expect(ev("log(1000)")).toBeCloseTo(3, 10);
    expect(ev("log(8, 2)")).toBeCloseTo(3, 10);
    expect(ev("ln(e)")).toBeCloseTo(1, 10);
    expect(ev("sin(pi/2)")).toBeCloseTo(1, 10);
    expect(ev("deg(pi)")).toBeCloseTo(180, 10);
    expect(ev("hypot(3, 4)")).toBe(5);
    expect(ev("fact(5)")).toBe(120);
    expect(ev("SQRT(9)")).toBe(3);
    expect(ev("pow(2, 8)")).toBe(256);
  });
  test("constants", () => {
    expect(ev("pi")).toBe(Math.PI);
    expect(ev("tau / 2")).toBe(Math.PI);
    expect(ev("e")).toBe(Math.E);
  });
  test("percent semantics", () => {
    expect(ev("15% of 80")).toBe(12);
    expect(ev("80 + 15%")).toBeCloseTo(92, 10);
    expect(ev("200 - 10%")).toBe(180);
    expect(ev("50%")).toBe(0.5);
    expect(ev("50% * 10")).toBe(5);
    expect(ev("10 % 3")).toBe(1); // modulo when an operand follows
  });
  test("factorial postfix", () => {
    expect(ev("5!")).toBe(120);
    expect(ev("3! + 1")).toBe(7);
    expect(ev("0!")).toBe(1);
  });
});

describe("evaluate — errors", () => {
  const bad = (s: string, re: RegExp) => expect(() => ev(s)).toThrow(re);
  test("syntax", () => {
    bad("", /Empty/);
    bad("2 +", /Missing operand/);
    bad("(2 + 3", /Unmatched '\('/);
    bad("2 + 3)", /Unmatched '\)'/);
    bad("2 3 +", /Malformed|Missing/);
    bad("foo + 1", /Unknown identifier "foo"/);
    bad("2 $ 3", /Unexpected character/);
    bad("sqrt 4", /needs parentheses/);
    bad("sqrt(1, 2)", /takes 1 argument/);
    bad("pow(2)", /takes 2 argument/);
  });
  test("domain", () => {
    bad("1 / 0", /Division by zero/);
    bad("5 % 0", /Modulo by zero/);
    bad("sqrt(-1)", /not a number/);
    bad("2.5!", /factorial needs/);
  });
  test("errors carry positions and are MathError", () => {
    try {
      ev("1 + bar");
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(MathError);
      expect((e as MathError).position).toBe(4);
    }
  });
  test("no code execution paths", () => {
    bad("process.exit(1)", /Unknown identifier/);
    bad("constructor", /Unknown identifier/);
    bad("1; 2", /Unexpected character/);
  });
});

describe("tokenize + formatNumber", () => {
  test("tokenizer distinguishes unary ops", () => {
    const toks = tokenize("-2 - 3");
    expect(toks.map((t) => (t.t === "op" ? t.v : t.t))).toEqual(["u-", "num", "-", "num"]);
  });
  test("formatNumber", () => {
    expect(formatNumber(14)).toBe("14");
    expect(formatNumber(1234567)).toBe("1,234,567");
    expect(formatNumber(0.1 + 0.2)).toBe("0.3");
    expect(formatNumber(2.33)).toBe("2.33");
    expect(formatNumber(1e-12)).toBe("1e-12");
    expect(formatNumber(Infinity)).toBe("∞");
  });
});
