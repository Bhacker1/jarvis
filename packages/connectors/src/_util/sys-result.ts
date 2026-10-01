// Tiny ToolResult constructors + a `defineTool` helper that validates input
// through the zod schema and converts thrown errors into `isError` results, so
// every system/Apple tool has uniform, model-friendly failure behaviour.
import type { z } from "zod/v4";
import type { Tool, ToolContext, ToolResult, ToolRisk } from "@jarvis/core";
import { capText, MODEL_TEXT_CAP } from "./sys-exec";

export function textResult(text: string, summary?: string, max: number = MODEL_TEXT_CAP): ToolResult {
  const t = capText(text, max);
  return { content: [{ type: "text", text: t }], summary: summary ?? firstLine(t) };
}

export function jsonResult(value: unknown, summary?: string): ToolResult {
  return { content: [{ type: "json", value }], summary };
}

export function errorResult(message: string, summary?: string): ToolResult {
  return { content: [{ type: "text", text: capText(message) }], isError: true, summary: summary ?? firstLine(message) };
}

export function imageResult(dataBase64: string, mediaType: "image/png" | "image/jpeg" = "image/png", text?: string): ToolResult {
  const content: ToolResult["content"] = [{ type: "image", mediaType, dataBase64 }];
  if (text) content.unshift({ type: "text", text });
  return { content, summary: text ? firstLine(text) : "image" };
}

export function firstLine(s: string, max = 120): string {
  const line = (s ?? "").split("\n").find((l) => l.trim().length > 0) ?? "";
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

/** Error → message without leaking stack traces to the model. */
export function errMessage(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

export interface DefineToolSpec<S extends z.ZodType> {
  name: string;
  description: string;
  inputSchema: S;
  risk: ToolRisk;
  hidden?: boolean;
  run(ctx: ToolContext, input: z.output<S>): Promise<ToolResult> | ToolResult;
}

/**
 * Build a Tool whose `run` (1) re-validates the input (the agent loop already
 * does this, but direct REST/protocol callers may not), (2) applies schema
 * defaults, and (3) converts any thrown error into an `isError` ToolResult.
 */
export function defineTool<S extends z.ZodType>(spec: DefineToolSpec<S>): Tool<z.output<S>> {
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema as unknown as z.ZodType<z.output<S>>,
    risk: spec.risk,
    hidden: spec.hidden,
    async run(ctx, rawInput) {
      const parsed = spec.inputSchema.safeParse(rawInput ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
        return errorResult(`Invalid input for ${spec.name}: ${issues}`);
      }
      try {
        return await spec.run(ctx, parsed.data as z.output<S>);
      } catch (e) {
        ctx.log("warn", `${spec.name} failed`, { error: errMessage(e) });
        return errorResult(`${spec.name} failed: ${errMessage(e)}`);
      }
    },
  };
}
