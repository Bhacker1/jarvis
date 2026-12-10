import { describe, expect, test } from "bun:test";
import { findByLabel, formatSnapshot, isSubmitAction, type RawSnapshot, type SnapshotItem } from "../cdp";
import { browserConnector, browserSettings } from "../browser";

const items: SnapshotItem[] = [
  { ref: "e1", tag: "h1", heading: 1, text: "Example Domain" },
  { ref: "e2", tag: "a", text: "More information...", href: "https://www.iana.org/domains/example" },
  { ref: "e3", tag: "input", type: "email", label: "Email address", placeholder: "you@example.com", submit: true },
  { ref: "e4", tag: "input", type: "password", label: "Password", value: "••••", submit: true },
  { ref: "e5", tag: "select", label: "Country", options: ["US", "CA"], value: "US" },
  { ref: "e6", tag: "input", type: "checkbox", label: "Remember me", checked: false },
  { ref: "e7", tag: "button", type: "submit", text: "Sign in", submit: true },
  { ref: "e8", tag: "button", text: "Cancel", disabled: true },
];
const snap: RawSnapshot = { url: "https://example.com/", title: "Example Domain", items, truncated: false };

describe("formatSnapshot", () => {
  test("compact numbered lines with labels, values, options, hrefs and submit markers", () => {
    const out = formatSnapshot(snap);
    expect(out.startsWith("Example Domain\nhttps://example.com/")).toBe(true);
    expect(out).toContain('e1 [h1] "Example Domain"');
    expect(out).toContain('e2 [a] "More information..." → https://www.iana.org/domains/example');
    expect(out).toContain('e3 [input:email] "Email address" placeholder="you@example.com" (submits form)');
    expect(out).toContain('e4 [input:password] "Password" value="••••"');
    expect(out).toContain("e5 [select]");
    expect(out).toContain("options: US | CA");
    expect(out).toContain("e6 [input:checkbox]");
    expect(out).toContain("unchecked");
    expect(out).toContain('e7 [button] "Sign in" (submits form)');
    expect(out).toContain("(disabled)");
  });
  test("respects max and reports truncation", () => {
    const out = formatSnapshot(snap, 3);
    expect(out).toContain("e3 ");
    expect(out).not.toContain("e4 ");
    expect(out).toContain("more elements not shown (limit 3)");
    expect(formatSnapshot({ ...snap, items: [] })).toContain("(no interactive or salient elements visible)");
  });
});

describe("isSubmitAction (risk escalation write → send)", () => {
  test("submit flag always escalates", () => expect(isSubmitAction("type", items[2]!, true)).toBe(true));
  test("clicking a submit button escalates", () => expect(isSubmitAction("click", items[6]!)).toBe(true));
  test("clicking a plain link/button does not", () => {
    expect(isSubmitAction("click", items[1]!)).toBe(false);
    expect(isSubmitAction("click", items[7]!)).toBe(false);
  });
  test("clicking into a form text field (focus) is not a submit, but Enter on it is", () => {
    expect(isSubmitAction("click", items[2]!)).toBe(false);
    expect(isSubmitAction("press", items[2]!)).toBe(true);
  });
  test("typing without submit, select, check, hover never escalate", () => {
    for (const a of ["type", "select", "check", "hover"] as const) expect(isSubmitAction(a, items[6]!)).toBe(false);
  });
  test("stale element → not escalated (caller errors out first)", () => expect(isSubmitAction("click", null)).toBe(false));
});

describe("findByLabel", () => {
  test("exact label, placeholder, then fuzzy", () => {
    expect(findByLabel(items, "Email address")?.ref).toBe("e3");
    expect(findByLabel(items, "you@example.com")?.ref).toBe("e3");
    expect(findByLabel(items, "pass")?.ref).toBe("e4");
    expect(findByLabel(items, "remember")?.ref).toBe("e6");
    expect(findByLabel(items, "Sign in")).toBeUndefined(); // buttons are not fields
    expect(findByLabel(items, "nope")).toBeUndefined();
  });
});

describe("browser connector registration", () => {
  const ctx = { getSetting: <T,>(_k: string, f: T): T => f } as never;
  test("new tools present with the right risks; old tools kept", () => {
    const tools = browserConnector.tools(ctx);
    const risk = Object.fromEntries(tools.map((t) => [t.name, t.risk]));
    expect(risk).toMatchObject({
      browser_open: "read", browser_snapshot: "read", browser_act: "write", browser_submit: "send", browser_fill_form: "write",
      browser_wait: "read", browser_back: "read", browser_scroll: "read", browser_get_text: "read", browser_screenshot: "read",
      browser_click: "write", browser_type: "write", browser_eval: "shell",
    });
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
  });
  test("settings default headless + persistent profile", () => {
    expect(browserSettings(ctx)).toEqual({ headless: true, persistProfile: true, keepSessionCookies: true });
    expect(browserSettings({ getSetting: <T,>(k: string, f: T): T => (k === "browser.headless" ? (false as T) : f) })).toEqual({ headless: false, persistProfile: true, keepSessionCookies: true });
  });
  test("session cookies are kept only with a persistent profile, and can be switched off", () => {
    const off = (key: string) => ({ getSetting: <T,>(k: string, f: T): T => (k === key ? (false as T) : f) });
    expect(browserSettings(off("browser.keepSessionCookies")).keepSessionCookies).toBe(false);
    expect(browserSettings(off("browser.persistProfile"))).toEqual({ headless: true, persistProfile: false, keepSessionCookies: false });
  });
  test("act schema rejects bad refs", () => {
    const act = browserConnector.tools(ctx).find((t) => t.name === "browser_act")!;
    expect(act.inputSchema.safeParse({ ref: "12", action: "click" }).success).toBe(false);
    expect(act.inputSchema.safeParse({ ref: "e12", action: "click" }).success).toBe(true);
  });
});
