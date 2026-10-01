// safari connector — tabs, open URL, read the current page's text (needs "Allow JavaScript from Apple Events").
import { z } from "zod/v4";
import type { Connector } from "@jarvis/core";
import { AS_JOIN_HELPERS, asString, runOsa, splitRows } from "../../_util/sys-osa";
import { appleAppSelfTest, appleAppStatus, automationRequirement } from "../../_util/sys-apple";
import { defineTool, errorResult, textResult } from "../../_util/sys-result";

const OpenInput = z.object({
  url: z.string().url().describe("Full URL including scheme."),
  where: z.enum(["new_tab", "current_tab", "new_window"]).default("new_tab").describe("Open in a new tab of the front window (default), replace the current tab, or a new window."),
  activate: z.boolean().default(true).describe("Bring Safari to the front."),
});

const PageTextInput = z.object({
  tabIndex: z.number().int().min(1).optional().describe("Tab number in the front window (from safari_list_tabs). Default: the current tab."),
  maxChars: z.number().int().min(500).max(20_000).default(12_000).describe("Truncate the page text beyond this (default 12000)."),
  selector: z.string().optional().describe("Optional CSS selector; returns innerText of the first match instead of the whole body (e.g. 'article', 'main')."),
});

export const LIST_TABS_SCRIPT = `${AS_JOIN_HELPERS}
tell application "Safari"
  set out to ""
  set wi to 0
  repeat with w in windows
    set wi to wi + 1
    set ti to 0
    set cur to 0
    try
      set cur to index of current tab of w
    end try
    repeat with t in tabs of w
      set ti to ti + 1
      set flag to ""
      if ti is cur then set flag to "*"
      set out to out & wi & (my __sep()) & ti & (my __sep()) & flag & (my __sep()) & (my __str(name of t)) & (my __sep()) & (my __str(URL of t)) & (my __row())
    end repeat
  end repeat
  return out
end tell`;

export function buildOpenScript(input: z.output<typeof OpenInput>): string {
  const u = asString(input.url);
  const act = input.activate ? "\n  activate" : "";
  if (input.where === "new_window") return `tell application "Safari"\n  make new document with properties {URL:${u}}${act}\n  return "opened"\nend tell`;
  if (input.where === "current_tab") return `tell application "Safari"\n  if (count of windows) is 0 then make new document\n  set URL of current tab of front window to ${u}${act}\n  return "opened"\nend tell`;
  return `tell application "Safari"
  if (count of windows) is 0 then
    make new document with properties {URL:${u}}
  else
    tell front window
      set newTab to make new tab with properties {URL:${u}}
      set current tab to newTab
    end tell
  end if${act}
  return "opened"
end tell`;
}

export function buildPageTextScript(input: z.output<typeof PageTextInput>): string {
  const js = input.selector
    ? `(function(){var el=document.querySelector(${JSON.stringify(input.selector)});return el?el.innerText:'__NO_MATCH__';})()`
    : `document.body ? document.body.innerText : ''`;
  const tab = input.tabIndex ? `tab ${input.tabIndex} of front window` : "current tab of front window";
  return `tell application "Safari"
  if (count of windows) is 0 then error "Safari has no open windows" number 9007
  set t to ${tab}
  set pageTitle to name of t
  set pageUrl to URL of t
  set txt to do JavaScript ${asString(js)} in t
  return pageTitle & (character id 31) & pageUrl & (character id 31) & txt
end tell`;
}

export const safariConnector: Connector = {
  id: "safari",
  name: "Safari",
  category: "apple",
  description: "Safari: list open tabs, open URLs, and read the text of the current page (requires 'Allow JavaScript from Apple Events').",
  icon: "compass",
  requirements: [
    automationRequirement("Safari"),
    {
      key: "permission.safari_js_apple_events",
      label: "Safari: Allow JavaScript from Apple Events",
      kind: "permission",
      optional: true,
      help: "Needed only for safari_current_page_text. Safari → Settings → Advanced → tick 'Show features for web developers'; then Develop menu → 'Allow JavaScript from Apple Events'.",
    },
  ],
  guidance: "Use safari_list_tabs to see what the user is looking at, then safari_current_page_text to read it. For headless browsing without disturbing the user's Safari, use the browser connector instead. safari_open_url is auto-approved but visibly changes the user's browser — say so.",
  status: () => appleAppStatus("Safari", { firstUseNote: "Ready. Reading page text additionally needs Develop → Allow JavaScript from Apple Events (the tool explains if it is off)." }),
  tools: () => [
    defineTool({
      name: "safari_list_tabs",
      description: "List every Safari window and tab with title and URL; the current tab of each window is marked with *.",
      inputSchema: z.object({}),
      risk: "read",
      async run(ctx) {
        const r = await runOsa(LIST_TABS_SCRIPT, { app: "Safari", timeoutMs: 30_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Safari error: ${r.error}`);
        const rows = splitRows(r.output);
        return textResult(rows.length ? rows.map(([w, t, cur, name, url]) => `w${w} t${t}${cur === "*" ? "*" : " "} ${name} — ${url}`).join("\n") : "Safari has no open tabs.", `${rows.length} tabs`);
      },
    }),
    defineTool({
      name: "safari_open_url",
      description: "Open a URL in Safari in a new tab (default), the current tab, or a new window, and optionally bring Safari forward.",
      inputSchema: OpenInput,
      risk: "write",
      async run(ctx, input) {
        const r = await runOsa(buildOpenScript(input), { app: "Safari", timeoutMs: 30_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Safari error: ${r.error}`);
        return textResult(`Opened ${input.url} in Safari (${input.where.replace("_", " ")}).`, `safari → ${input.url}`);
      },
    }),
    defineTool({
      name: "safari_current_page_text",
      description: "Return the visible text (document.body.innerText, or of a CSS selector) of the current Safari tab or a given tab, plus its title and URL. Requires Safari's 'Allow JavaScript from Apple Events' — the error explains how to enable it if off.",
      inputSchema: PageTextInput,
      risk: "read",
      async run(ctx, input) {
        const r = await runOsa(buildPageTextScript(input), { app: "Safari", timeoutMs: 45_000, signal: ctx.signal });
        if (!r.ok) return errorResult(`Safari error: ${r.error}`);
        const [title, url, ...rest] = r.output.split("\u001f");
        let text = rest.join("\u001f");
        if (text === "__NO_MATCH__") return errorResult(`No element matches selector "${input.selector}" on ${url}.`);
        text = text.replace(/\n{3,}/g, "\n\n").trim();
        const truncated = text.length > input.maxChars;
        if (truncated) text = text.slice(0, input.maxChars) + "\n…[truncated]";
        return textResult(`Title: ${title}\nURL: ${url}\n\n${text || "(page has no visible text)"}`, `read ${title}`);
      },
    }),
  ],
  selfTest: () => appleAppSelfTest("Safari"),
};
