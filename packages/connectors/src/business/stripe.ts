// stripe connector — Stripe REST API (read only) with a secret or restricted key.
import { z } from "zod/v4";
import type { Connector, ConnectorRequirement, ToolContext } from "@jarvis/core";
import { apiRequest, bearer, credentialStatus, defineTool, fmtWhen, requireSecret, textResult, timedTest, userTz } from "../_util/comms-common";

const API = "https://api.stripe.com/v1";
const KEY_HINT = "Stripe Dashboard → Developers → API keys. Prefer a *restricted* key with read-only access to Balance, Charges, Customers and Subscriptions; paste it into `stripe.secretKey`.";
const requirements: ConnectorRequirement[] = [{ key: "stripe.secretKey", label: "Stripe secret/restricted key", kind: "secret", help: KEY_HINT, placeholder: "rk_live_… or sk_live_…" }];

type Rec = Record<string, unknown>;
type Ctx = Pick<ToolContext, "getSecret" | "getSetting" | "signal">;

async function stripe<T = Rec>(ctx: Ctx, path: string, query: Record<string, string | number | undefined> = {}): Promise<T> {
  const key = requireSecret(ctx, "stripe.secretKey", KEY_HINT);
  const r = await apiRequest<T>(API + path, { headers: bearer(key, { "Stripe-Version": "2024-06-20" }), query, service: "Stripe", signal: ctx.signal });
  return r.json as T;
}

const ZERO_DECIMAL = new Set(["bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf"]);

/** Minor units → "$12.34" / "¥1,200" (pure). */
export function formatMoney(amountMinor: number, currency: string): string {
  const cur = String(currency ?? "usd").toLowerCase();
  const major = ZERO_DECIMAL.has(cur) ? amountMinor : amountMinor / 100;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: cur.toUpperCase(), maximumFractionDigits: ZERO_DECIMAL.has(cur) ? 0 : 2 }).format(major);
  } catch {
    return `${major.toFixed(ZERO_DECIMAL.has(cur) ? 0 : 2)} ${cur.toUpperCase()}`;
  }
}

export function summarizeBalance(b: Rec): string {
  const line = (label: string, arr: unknown) => {
    const items = Array.isArray(arr) ? (arr as Rec[]) : [];
    return items.length ? `${label}: ${items.map((x) => formatMoney(Number(x.amount ?? 0), String(x.currency ?? "usd"))).join(", ")}` : null;
  };
  const key = typeof b.livemode === "boolean" ? (b.livemode ? "live" : "TEST mode") : "";
  return [line("Available", b.available), line("Pending", b.pending), line("Connect reserved", b.connect_reserved), key ? `(${key})` : null].filter(Boolean).join("\n");
}

export const stripeConnector: Connector = {
  id: "stripe",
  name: "Stripe",
  category: "business",
  description: "Read-only view of your Stripe account: balance, recent charges and payments, customers and subscriptions.",
  icon: "credit-card",
  requirements,
  guidance: "Read only — JARVIS never moves money. Amounts are reported in the account currency; test-mode keys show test data (status says which).",
  status: (ctx) => {
    const s = credentialStatus(ctx, requirements, "Key present.");
    if (s.state !== "ready") return s;
    const key = ctx.getSecret("stripe.secretKey") ?? "";
    const mode = key.includes("_test_") ? "TEST mode key" : key.startsWith("rk_") ? "restricted live key" : "live key";
    return { state: "ready", detail: `Stripe ${mode} present (read-only tools).` };
  },
  tools: () => [
    defineTool({
      name: "stripe_balance",
      description: "Current Stripe balance: available and pending amounts per currency, and whether the key is live or test.",
      inputSchema: z.object({}),
      risk: "read",
      async run(ctx) {
        const b = await stripe(ctx, "/balance");
        return textResult(summarizeBalance(b), "Stripe balance");
      },
    }),
    defineTool({
      name: "stripe_recent_charges",
      description: "Most recent Stripe charges/payments with amount, status, customer/email, description and time; optional day window and status filter.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).default(20),
        days: z.number().int().min(1).max(365).optional().describe("Only charges created in the last N days."),
        status: z.enum(["any", "succeeded", "pending", "failed"]).default("any"),
      }),
      risk: "read",
      async run(ctx, input) {
        const q: Record<string, string | number | undefined> = { limit: input.limit, "expand[]": "data.customer" };
        if (input.days) q["created[gte]"] = Math.floor(Date.now() / 1000) - input.days * 86_400;
        const r = await stripe<{ data: Rec[] }>(ctx, "/charges", q);
        const tz = userTz(ctx);
        const rows = r.data.filter((c) => input.status === "any" || c.status === input.status);
        const total = rows.filter((c) => c.status === "succeeded" && !c.refunded).reduce((s, c) => s + Number(c.amount ?? 0) - Number(c.amount_refunded ?? 0), 0);
        const cur = String(rows[0]?.currency ?? "usd");
        const lines = rows.map((c) => {
          const cust = c.customer as Rec | string | null;
          const who = (typeof cust === "object" && cust ? (cust.email ?? cust.name) : null) ?? (c.billing_details as Rec | undefined)?.email ?? c.receipt_email ?? (typeof cust === "string" ? cust : "") ?? "";
          return `${fmtWhen(Number(c.created) * 1000, tz)} · ${formatMoney(Number(c.amount), String(c.currency))} ${String(c.status)}${c.refunded ? " (refunded)" : Number(c.amount_refunded) > 0 ? ` (${formatMoney(Number(c.amount_refunded), String(c.currency))} refunded)` : ""}${who ? ` · ${String(who)}` : ""}${c.description ? ` · ${String(c.description).slice(0, 60)}` : ""}`;
        });
        return textResult(`${rows.length} charge(s)${input.days ? ` in the last ${input.days} day(s)` : ""}; net succeeded ${formatMoney(total, cur)}:\n${lines.join("\n") || "none"}`, `${rows.length} Stripe charges`);
      },
    }),
    defineTool({
      name: "stripe_recent_customers",
      description: "Most recently created Stripe customers (name, email, created, currency) or search customers by email/name.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).default(20),
        email: z.string().optional().describe("Filter by exact email."),
        query: z.string().optional().describe("Stripe search query, e.g. \"name~'stark'\" or \"email:'tony@stark.com'\"."),
      }),
      risk: "read",
      async run(ctx, input) {
        const r = input.query
          ? await stripe<{ data: Rec[] }>(ctx, "/customers/search", { query: input.query, limit: input.limit })
          : await stripe<{ data: Rec[] }>(ctx, "/customers", { limit: input.limit, email: input.email });
        const tz = userTz(ctx);
        const lines = r.data.map((c) => `• ${String(c.name ?? "(no name)")} <${String(c.email ?? "no email")}> — ${String(c.id)} · since ${fmtWhen(Number(c.created) * 1000, tz)}${c.delinquent ? " · DELINQUENT" : ""}`);
        return textResult(lines.join("\n") || "No customers.", `${r.data.length} Stripe customers`);
      },
    }),
    defineTool({
      name: "stripe_subscriptions",
      description: "Stripe subscriptions with status, plan/price, amount per interval, customer and next renewal; defaults to active ones. Also totals the monthly recurring revenue of the listed subscriptions.",
      inputSchema: z.object({
        status: z.enum(["active", "trialing", "past_due", "canceled", "unpaid", "all"]).default("active"),
        limit: z.number().int().min(1).max(100).default(50),
      }),
      risk: "read",
      async run(ctx, input) {
        const r = await stripe<{ data: Rec[] }>(ctx, "/subscriptions", { status: input.status, limit: input.limit, "expand[]": "data.customer" });
        const tz = userTz(ctx);
        let mrrMinor = 0;
        let mrrCur = "usd";
        const lines = r.data.map((s) => {
          const items = (((s.items as Rec | undefined)?.data ?? []) as Rec[]).map((it) => {
            const price = (it.price ?? {}) as Rec;
            const rec = (price.recurring ?? {}) as Rec;
            const qty = Number(it.quantity ?? 1);
            const amt = Number(price.unit_amount ?? 0) * qty;
            const interval = String(rec.interval ?? "month");
            const count = Number(rec.interval_count ?? 1);
            if (s.status === "active" || s.status === "trialing") {
              const perMonth = interval === "year" ? amt / (12 * count) : interval === "month" ? amt / count : interval === "week" ? (amt * 52) / 12 / count : interval === "day" ? (amt * 365) / 12 / count : 0;
              mrrMinor += perMonth;
              mrrCur = String(price.currency ?? mrrCur);
            }
            return `${formatMoney(amt, String(price.currency ?? "usd"))}/${count > 1 ? `${count} ` : ""}${interval}${qty > 1 ? ` ×${qty}` : ""} ${String(price.nickname ?? (price.product as string | undefined) ?? "")}`.trim();
          });
          const cust = s.customer as Rec | string;
          const who = typeof cust === "object" && cust ? String(cust.email ?? cust.name ?? cust.id) : String(cust);
          return `• ${String(s.status)} · ${items.join(" + ") || "(no items)"} · ${who} · renews ${fmtWhen(Number(s.current_period_end) * 1000, tz)}${s.cancel_at_period_end ? " (cancels at period end)" : ""}`;
        });
        return textResult(`${r.data.length} subscription(s) [${input.status}]${mrrMinor ? `; MRR ≈ ${formatMoney(Math.round(mrrMinor), mrrCur)}` : ""}:\n${lines.join("\n") || "none"}`, `${r.data.length} Stripe subscriptions`);
      },
    }),
  ],
  selfTest: (ctx) =>
    timedTest(async () => {
      const b = await stripe(ctx, "/balance");
      return `Stripe reachable (${b.livemode ? "live" : "test"} mode): ${summarizeBalance(b).split("\n")[0]}`;
    }),
};
