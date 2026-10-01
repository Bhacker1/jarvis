// fx connector — exchange rates and conversion via frankfurter.app (ECB reference rates, no key).
import { z } from "zod/v4";
import type { Connector, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { errorFrom, errorResult, fetchJson, textResult } from "../_util/web-fetch";

const API = "https://api.frankfurter.app";

interface LatestResp {
  amount?: number;
  base?: string;
  date?: string;
  rates?: Record<string, number>;
  message?: string;
}

const cur = (label: string) => z.string().regex(/^[A-Za-z]{3}$/, "3-letter ISO 4217 code").describe(label);

const ratesSchema = z.object({
  base: cur("Base currency ISO code, e.g. USD.").default("USD"),
  symbols: z.array(cur("Quote currency code.")).max(30).optional().describe("Quote currencies to include (default: all ~30 ECB currencies)."),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Historical date YYYY-MM-DD (default: latest working day)."),
});
const convertSchema = z.object({
  amount: z.number().finite().describe("Amount in the source currency."),
  from: cur("Source currency ISO code, e.g. USD."),
  to: cur("Target currency ISO code, e.g. EUR."),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Historical date YYYY-MM-DD (default: latest)."),
});

export function formatRates(data: LatestResp): string {
  const rates = Object.entries(data.rates ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return `1 ${data.base} on ${data.date}:\n${rates.map(([c, r]) => `  ${c} ${r}`).join("\n")}`;
}

async function runRates(ctx: ToolContext, input: z.infer<typeof ratesSchema>): Promise<ToolResult> {
  const base = input.base.toUpperCase();
  const params = new URLSearchParams({ from: base });
  if (input.symbols?.length) params.set("to", input.symbols.map((s) => s.toUpperCase()).filter((s) => s !== base).join(","));
  try {
    const data = await fetchJson<LatestResp>(`${API}/${input.date ?? "latest"}?${params}`, { signal: ctx.signal });
    if (!data.rates || !Object.keys(data.rates).length) return errorResult(`No rates returned for ${base}${data.message ? ` (${data.message})` : ""}. Frankfurter covers ~30 major currencies (ECB).`);
    return textResult(formatRates(data), `FX rates for ${base} (${data.date})`);
  } catch (e) {
    return errorFrom(e, "FX lookup failed");
  }
}

async function runConvert(ctx: ToolContext, input: z.infer<typeof convertSchema>): Promise<ToolResult> {
  const from = input.from.toUpperCase();
  const to = input.to.toUpperCase();
  if (from === to) return textResult(`${input.amount} ${from} = ${input.amount} ${to} (same currency).`, "Same currency");
  try {
    const params = new URLSearchParams({ amount: String(input.amount), from, to });
    const data = await fetchJson<LatestResp>(`${API}/${input.date ?? "latest"}?${params}`, { signal: ctx.signal });
    const result = data.rates?.[to];
    if (result == null) return errorResult(`No rate for ${from}→${to}${data.message ? ` (${data.message})` : ""}. Frankfurter covers ~30 major currencies; crypto is not included (use get_crypto_price).`);
    const rate = result / input.amount;
    return textResult(`${input.amount} ${from} = ${result.toFixed(2)} ${to} (rate ${rate.toFixed(6)}, ECB reference ${data.date})`, `${input.amount} ${from} → ${result.toFixed(2)} ${to}`);
  } catch (e) {
    return errorFrom(e, "FX conversion failed");
  }
}

const ratesTool: Tool<z.infer<typeof ratesSchema>> = {
  name: "get_fx_rates",
  description: "Exchange rates for a base currency against others (ECB reference rates via frankfurter.app, updated each working day; historical dates supported). No key.",
  inputSchema: ratesSchema,
  risk: "read",
  run: runRates,
};
const convertTool: Tool<z.infer<typeof convertSchema>> = {
  name: "convert_currency",
  description: "Convert an amount between two fiat currencies at the latest (or a historical) ECB reference rate. For crypto use get_crypto_price.",
  inputSchema: convertSchema,
  risk: "read",
  run: runConvert,
};

export const fxConnector: Connector = {
  id: "fx",
  name: "Currency (FX)",
  category: "data",
  description: "Fiat exchange rates and conversion (frankfurter.app / ECB, no key).",
  icon: "coins",
  requirements: [],
  status() {
    return { state: "ready" as const, detail: "No setup needed." };
  },
  tools(): Tool[] {
    return [ratesTool, convertTool];
  },
  async selfTest() {
    const t0 = Date.now();
    try {
      const data = await fetchJson<LatestResp>(`${API}/latest?from=USD&to=EUR`, { timeoutMs: 8000 });
      const r = data.rates?.EUR;
      return { ok: typeof r === "number", detail: typeof r === "number" ? `USD/EUR ${r} (${data.date})` : "No rate", durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
};
