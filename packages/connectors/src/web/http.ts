// http connector — raw HTTP for the agent.
//   http_get      [read]  GET a URL → status + text (HTML → readable text) or JSON.
//   http_request  [send]  Any method with headers/body; mutating calls leave the machine.
import { z } from "zod/v4";
import type { Connector, ConnectorContext, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { clipText, errorFrom, errorResult, extractTitle, htmlToText, hostOf, isHttpUrl, normalizeUrl, webFetch, type WebFetchResponse } from "../_util/web-fetch";

const TEXT_CAP = 40_000;

const headersSchema = z
  .record(z.string(), z.string())
  .optional()
  .describe("Extra request headers, e.g. {\"Authorization\": \"Bearer …\", \"Accept\": \"application/json\"}. Content-Type defaults to application/json when a JSON body is given.");

const asSchema = z
  .enum(["auto", "text", "json", "raw"])
  .default("auto")
  .describe("How to return the body. auto: JSON when the response is JSON, readable text when HTML, otherwise the raw text. text: always HTML→text. json: parse as JSON (error if not JSON). raw: untouched body text.");

const getSchema = z.object({
  url: z.string().min(1).describe("Absolute http(s) URL. 'https://' is assumed when the scheme is missing."),
  headers: headersSchema,
  as: asSchema,
  maxChars: z.number().int().min(500).max(TEXT_CAP).default(TEXT_CAP).describe("Cap on returned body characters (default 40000)."),
});

const requestSchema = z.object({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]).describe("HTTP method."),
  url: z.string().min(1).describe("Absolute http(s) URL."),
  headers: headersSchema,
  body: z.string().optional().describe("Raw request body (string). Use `json` instead for JSON payloads."),
  json: z.unknown().optional().describe("JSON payload; serialised and sent with Content-Type: application/json."),
  as: asSchema,
  maxChars: z.number().int().min(500).max(TEXT_CAP).default(TEXT_CAP).describe("Cap on returned body characters (default 40000)."),
});

type GetInput = z.infer<typeof getSchema>;
type RequestInput = z.infer<typeof requestSchema>;

const INTERESTING_HEADERS = ["content-type", "content-length", "location", "last-modified", "etag", "x-ratelimit-remaining", "retry-after", "server"];

export function renderResponse(res: WebFetchResponse, as: GetInput["as"], maxChars: number): ToolResult {
  const ct = res.contentType.toLowerCase();
  const isJson = ct.includes("json") || (as === "auto" && /^\s*[[{]/.test(res.text) && !ct.includes("html"));
  const isHtml = ct.includes("html") || (!ct && /<html|<!doctype html/i.test(res.text.slice(0, 2000)));
  const headerLines = INTERESTING_HEADERS.map((h) => {
    const v = res.headers.get(h);
    return v ? `${h}: ${v}` : null;
  }).filter(Boolean) as string[];
  const meta = `HTTP ${res.status} ${res.url}${res.truncated ? " (body clipped at size cap)" : ""}\n${headerLines.join("\n")}`.trim();

  if (as === "json" || (as === "auto" && isJson)) {
    try {
      const value = JSON.parse(res.text);
      const pretty = JSON.stringify(value, null, 1);
      return {
        content: [{ type: "text", text: `${meta}\n\n${clipText(pretty, maxChars)}` }],
        isError: !res.ok,
        summary: `HTTP ${res.status} ${hostOf(res.url)} (json)`,
      };
    } catch {
      if (as === "json") return errorResult(`${meta}\n\nThe body is not valid JSON (content-type ${res.contentType || "unknown"}). First bytes: ${clipText(res.text, 300)}`);
    }
  }
  if (as === "text" || (as === "auto" && isHtml)) {
    const title = extractTitle(res.text);
    const body = htmlToText(res.text, { maxChars });
    return {
      content: [{ type: "text", text: `${meta}${title ? `\ntitle: ${title}` : ""}\n\n${body || "(no readable text)"}` }],
      isError: !res.ok,
      summary: `HTTP ${res.status} ${hostOf(res.url)}${title ? ` — ${title}` : ""}`,
    };
  }
  const looksBinary = /[\x00-\x08\x0E-\x1F]/.test(res.text.slice(0, 512));
  const body = looksBinary ? `(binary body, ${res.bytes.byteLength} bytes, ${res.contentType || "unknown type"} — not shown)` : clipText(res.text, maxChars);
  return { content: [{ type: "text", text: `${meta}\n\n${body}` }], isError: !res.ok, summary: `HTTP ${res.status} ${hostOf(res.url)}` };
}

async function doRequest(ctx: ToolContext, input: RequestInput): Promise<ToolResult> {
  const url = normalizeUrl(input.url);
  if (!isHttpUrl(url)) return errorResult(`Not an http(s) URL: ${input.url}`);
  const headers: Record<string, string> = { ...(input.headers ?? {}) };
  let body: string | undefined = input.body;
  if (input.json !== undefined) {
    body = JSON.stringify(input.json);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) headers["content-type"] = "application/json";
  }
  if ((input.method === "GET" || input.method === "HEAD") && body !== undefined) body = undefined;
  try {
    const res = await webFetch(url, { method: input.method, headers, body, signal: ctx.signal });
    ctx.log("debug", "http request", { method: input.method, host: hostOf(url), status: res.status, ms: res.durationMs });
    return renderResponse(res, input.as, input.maxChars);
  } catch (e) {
    return errorFrom(e, `${input.method} ${hostOf(url)} failed`);
  }
}

const httpGet: Tool<GetInput> = {
  name: "http_get",
  description:
    "Fetch a URL with HTTP GET and return the status line, key headers and the body. HTML pages are converted to readable text (title + content, scripts/nav removed); JSON is pretty-printed. Use for reading web pages, public APIs, raw files and feeds. Body is capped at 40k characters. No side effects.",
  inputSchema: getSchema,
  risk: "read",
  run: (ctx, input) => doRequest(ctx, { ...input, method: "GET", body: undefined, json: undefined }),
};

const httpRequest: Tool<RequestInput> = {
  name: "http_request",
  description:
    "Send an arbitrary HTTP request (POST/PUT/PATCH/DELETE/GET…) with custom headers and a string or JSON body, and return status + headers + body (HTML→text / JSON pretty-printed). Use for calling APIs that change state (create, update, delete, webhooks). For plain reads prefer http_get. Requests leave this machine, so they need approval unless the user allowed it.",
  inputSchema: requestSchema,
  risk: "send",
  run: doRequest,
};

export const httpConnector: Connector = {
  id: "http",
  name: "HTTP",
  category: "web",
  description: "Raw HTTP: fetch any URL or call any REST API, with HTML-to-text and JSON handling.",
  icon: "globe",
  requirements: [],
  status(): { state: "ready"; detail: string } {
    return { state: "ready", detail: "No setup needed." };
  },
  tools(_ctx: ConnectorContext): Tool[] {
    return [httpGet, httpRequest];
  },
  async selfTest() {
    const t0 = Date.now();
    try {
      const res = await webFetch("https://example.com/", { timeoutMs: 8000 });
      return { ok: res.ok, detail: res.ok ? `GET example.com → ${res.status}` : `example.com answered ${res.status}`, durationMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, durationMs: Date.now() - t0 };
    }
  },
  guidance:
    "http_get is the general-purpose reader for any URL (pages, APIs, files). Use http_request only when the call mutates something or needs a non-GET method. Add an Authorization header yourself when the user has given a token via another connector's secret — never guess credentials.",
};
