// units_math connector — local, offline: safe arithmetic (shunting-yard, no eval) and unit conversion.
import { z } from "zod/v4";
import type { Connector, Tool, ToolResult } from "@jarvis/core";
import { errorResult, textResult } from "../_util/web-fetch";
import { evaluate, formatNumber, MathError } from "./math-eval";
import { CATEGORIES, convertUnits, listUnits, parseQuantity, UnitError } from "./units";

const calcSchema = z.object({
  expression: z.string().min(1).max(2000).describe("Arithmetic expression, e.g. '(1200 * 1.08) / 12', '2^10', 'sqrt(2) * pi', '15% of 80', '80 + 15%', 'round(7/3, 2)', 'avg(3, 4, 5)', '5!'. Operators + - * / % ^; functions sqrt cbrt abs round floor ceil ln log log2 exp sin cos tan min max sum avg hypot fact; constants pi e tau phi."),
});
const convertSchema = z.object({
  value: z.number().finite().describe("The numeric amount to convert."),
  from: z.string().min(1).max(40).describe("Source unit, e.g. 'mi', 'kg', '°F', 'GiB', 'gal', 'mph', 'acre'."),
  to: z.string().min(1).max(40).describe("Target unit in the same category, e.g. 'km', 'lb', '°C', 'MB', 'l', 'km/h', 'ha'."),
});
const quantitySchema = z.object({
  quantity: z.string().min(1).max(80).describe("A quantity with unit, e.g. '26.2 miles', '180 lbs', '72 F', '1.5 TB'."),
  to: z.string().min(1).max(40).describe("Target unit."),
});

function renderConversion(value: number, from: string, to: string): ToolResult {
  try {
    const c = convertUnits(value, from, to);
    const text = `${formatNumber(c.value)} ${c.from} = ${formatNumber(c.result)} ${c.to}`;
    return textResult(text, text);
  } catch (e) {
    if (e instanceof UnitError) {
      const units = listUnits();
      return errorResult(`${e.message}\nAvailable units: ${Object.entries(units).map(([c, u]) => `${c}: ${u.join(", ")}`).join("; ")}`);
    }
    return errorResult((e as Error).message);
  }
}

const calcTool: Tool<z.infer<typeof calcSchema>> = {
  name: "calculate",
  description: "Evaluate an arithmetic expression exactly and safely (no code execution): precedence, parentheses, unary minus, powers, percentages ('15% of 80', '80 + 15%'), common math functions and constants. Use for any non-trivial arithmetic instead of computing in your head.",
  inputSchema: calcSchema,
  risk: "read",
  async run(_ctx, input) {
    try {
      const v = evaluate(input.expression);
      const text = `${input.expression.trim()} = ${formatNumber(v)}`;
      return textResult(Number.isInteger(v) || Math.abs(v) >= 1e15 ? text : `${text}\n(exact: ${v})`, text);
    } catch (e) {
      if (e instanceof MathError) return errorResult(`Could not evaluate: ${e.message}${e.position != null ? ` (at position ${e.position + 1})` : ""}`);
      return errorResult(`Could not evaluate: ${(e as Error).message}`);
    }
  },
};

const convertTool: Tool<z.infer<typeof convertSchema>> = {
  name: "convert_units",
  description: `Convert a value between units of the same kind: ${CATEGORIES.join(", ")} (e.g. mi↔km, lb↔kg, °F↔°C, GiB↔GB, gal↔l, mph↔km/h, acre↔ha, hours↔minutes). Offline and exact.`,
  inputSchema: convertSchema,
  risk: "read",
  async run(_ctx, input) {
    return renderConversion(input.value, input.from, input.to);
  },
};

const quantityTool: Tool<z.infer<typeof quantitySchema>> = {
  name: "convert_quantity",
  description: "Convert a quantity written as text ('26.2 miles', '72 F', '1.5 TB') into another unit. Convenience wrapper around convert_units when the number and unit arrive together.",
  inputSchema: quantitySchema,
  risk: "read",
  async run(_ctx, input) {
    const q = parseQuantity(input.quantity);
    if (!q) return errorResult(`Could not parse "${input.quantity}" as a number followed by a unit (e.g. '12 ft').`);
    return renderConversion(q.value, q.unit, input.to);
  },
};

export const unitsMathConnector: Connector = {
  id: "units_math",
  name: "Calculator & units",
  category: "data",
  description: "Exact arithmetic and unit conversions, fully offline.",
  icon: "calculator",
  requirements: [],
  status() {
    return { state: "ready" as const, detail: "Local; no setup needed." };
  },
  tools(): Tool[] {
    return [calcTool, convertTool, quantityTool];
  },
  async selfTest() {
    const t0 = Date.now();
    try {
      const ok = evaluate("2 + 3 * 4") === 14 && Math.abs(convertUnits(100, "°F", "°C").result - 37.7778) < 0.001;
      return { ok, detail: ok ? "2+3*4=14; 100°F=37.78°C" : "unexpected results", durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
  guidance: "Never do arithmetic with more than two operands or any decimals in your head — call calculate. Use convert_units for every unit conversion the user asks for.",
};
