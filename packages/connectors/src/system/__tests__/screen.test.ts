import { describe, expect, test } from "bun:test";
import { describeWindows, parseWindowList, pickFrontWindow, SCREEN_JPEG_QUALITY, SCREEN_MAX_PX, screenConnector } from "../screen";
import { sipsArgs } from "../screenshot";

describe("parseWindowList", () => {
  test("frontmost app + de-duplicated windows, skipping blanks and missing values", () => {
    const out = ["FRONT\tSafari", "Safari\tGitHub - jarvis", "Safari\tGitHub - jarvis", "Finder\tDownloads", "Terminal\tmissing value", "", "garbage-line", "Code\tpage.tsx — jarvis"].join("\n") + "\n";
    const r = parseWindowList(out);
    expect(r.frontApp).toBe("Safari");
    expect(r.windows).toEqual([
      { app: "Safari", title: "GitHub - jarvis" },
      { app: "Finder", title: "Downloads" },
      { app: "Code", title: "page.tsx — jarvis" },
    ]);
  });
  test("empty / permission-denied output", () => {
    expect(parseWindowList("")).toEqual({ frontApp: null, windows: [] });
    const d = describeWindows(parseWindowList(""));
    expect(d).toContain("Frontmost app: (unknown");
    expect(d).toContain("Visible windows: (none reported)");
  });
  test("describeWindows caps the list", () => {
    const list = { frontApp: "A", windows: Array.from({ length: 30 }, (_, i) => ({ app: "A", title: `w${i}` })) };
    const d = describeWindows(list, 25);
    expect(d).toContain("• A — w24");
    expect(d).not.toContain("w25");
    expect(d).toContain("… 5 more");
  });
});

describe("pickFrontWindow (CoreGraphics list)", () => {
  test("prefers the first titled layer-0 window, falls back to the first, null when none", () => {
    expect(pickFrontWindow("4673\t\n4595\tbeni — zsh — 207×58\n")).toEqual({ id: 4595, title: "beni — zsh — 207×58" });
    expect(pickFrontWindow("4673\t\n")).toEqual({ id: 4673, title: "" });
    expect(pickFrontWindow("")).toBeNull();
    expect(pickFrontWindow("garbage")).toBeNull();
  });
});

describe("image downscale args", () => {
  test("sips downscales to ≤1280px JPEG q70 for look_at_screen", () => {
    expect(sipsArgs("/t/a.png", "/t/a.jpg", SCREEN_MAX_PX, SCREEN_JPEG_QUALITY)).toEqual([
      "sips", "-s", "format", "jpeg", "-s", "formatOptions", "70", "-Z", "1280", "/t/a.png", "--out", "/t/a.jpg",
    ]);
  });
});

describe("screen connector", () => {
  test("two read tools, system category", () => {
    const tools = screenConnector.tools({} as never);
    expect(screenConnector.category).toBe("system");
    expect(tools.map((t) => [t.name, t.risk])).toEqual([["look_at_screen", "read"], ["look_at_window", "read"]]);
    expect(tools[1]!.inputSchema.safeParse({}).success).toBe(false);
    expect(tools[0]!.inputSchema.safeParse({ question: "what is this?", display: 1 }).success).toBe(true);
  });
});
