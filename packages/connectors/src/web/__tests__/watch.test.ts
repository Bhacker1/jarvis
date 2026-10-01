import { describe, expect, test } from "bun:test";
import { evaluateWatch, extractBySelector, extractNumber, hashText, normalizeForHash, parseSimpleSelector, pollWatches, snapshotFromHtml, summarizeTextDiff, type WatchItem, type WatchSnapshot } from "../watch";

const PAGE = `<html><body>
<header class="top">Site</header>
<main>
  <h1 id="title">Widget Pro</h1>
  <div class="price-box"><span class="price" data-testid="price">$1,299.00</span> <s class="price old">$1,499.00</s></div>
  <p>In stock. Updated 10:42 am, 3 minutes ago.</p>
  <img src="x.png" class="hero">
  <div class="nested"><div class="nested">inner</div>tail</div>
</main>
</body></html>`;

describe("parseSimpleSelector", () => {
  test("supported forms", () => {
    expect(parseSimpleSelector("span.price")).toEqual({ tag: "span", classes: ["price"], attrs: [] });
    expect(parseSimpleSelector("#title")).toEqual({ id: "title", classes: [], attrs: [] });
    expect(parseSimpleSelector("div.a.b[data-x=1][hidden]")).toEqual({ tag: "div", classes: ["a", "b"], attrs: [{ name: "data-x", value: "1" }, { name: "hidden", value: undefined }] });
    expect(parseSimpleSelector('span[data-testid="price"]')).toEqual({ tag: "span", classes: [], attrs: [{ name: "data-testid", value: "price" }] });
  });
  test("rejects combinators and pseudo-classes", () => {
    expect(parseSimpleSelector("div > span")).toBeNull();
    expect(parseSimpleSelector("a:hover")).toBeNull();
    expect(parseSimpleSelector("")).toBeNull();
  });
});

describe("extractBySelector", () => {
  test("by id, class, attribute, tag", () => {
    expect(extractBySelector(PAGE, "#title")).toBe('<h1 id="title">Widget Pro</h1>');
    expect(extractBySelector(PAGE, ".price")).toBe('<span class="price" data-testid="price">$1,299.00</span>');
    expect(extractBySelector(PAGE, "s.price.old")).toBe('<s class="price old">$1,499.00</s>');
    expect(extractBySelector(PAGE, "[data-testid=price]")).toContain("$1,299.00");
    expect(extractBySelector(PAGE, "header")).toBe('<header class="top">Site</header>');
  });
  test("nested same-tag elements are depth-matched", () => {
    expect(extractBySelector(PAGE, "div.nested")).toBe('<div class="nested"><div class="nested">inner</div>tail</div>');
  });
  test("void elements and misses", () => {
    expect(extractBySelector(PAGE, "img.hero")).toBe('<img src="x.png" class="hero">');
    expect(extractBySelector(PAGE, ".missing")).toBeNull();
    expect(() => extractBySelector(PAGE, "div > p")).toThrow(/Unsupported selector/);
  });
});

describe("extractNumber", () => {
  test("currency, separators, suffixes", () => {
    expect(extractNumber("$1,299.00")).toBe(1299);
    expect(extractNumber("Price: 1.234,56 €")).toBe(1234.56);
    expect(extractNumber("12k followers")).toBe(12000);
    expect(extractNumber("about 3.5M")).toBe(3500000);
    expect(extractNumber("-42")).toBe(-42);
    expect(extractNumber("0.75")).toBe(0.75);
    expect(extractNumber("1,5")).toBe(1.5);
    expect(extractNumber("no digits")).toBeNull();
    expect(extractNumber("")).toBeNull();
  });
});

describe("hashing", () => {
  test("normalizeForHash drops volatile tokens", () => {
    expect(normalizeForHash("In stock. Updated 10:42 am, 3 minutes ago.")).toBe("In stock. Updated , .");
    expect(hashText("a  b\n c")).toBe(hashText("a b c"));
    expect(hashText("a")).not.toBe(hashText("b"));
    expect(hashText("x")).toHaveLength(24);
  });
});

describe("snapshotFromHtml + evaluateWatch", () => {
  const base: WatchItem = { id: "w1", url: "https://shop.test/p", kind: "price", cssSelector: ".price", threshold: 5, createdAt: 0 };

  test("price snapshot parses the number", () => {
    const snap = snapshotFromHtml(PAGE, base);
    expect(snap.value).toBe(1299);
    expect(snap.text).toBe("$1,299.00");
  });
  test("price watch: baseline, below threshold, above threshold", () => {
    const snap = snapshotFromHtml(PAGE, base);
    expect(evaluateWatch(base, snap).changed).toBe(false);
    expect(evaluateWatch(base, snap).reason).toBe("baseline");
    const armed: WatchItem = { ...base, lastHash: "h", lastValue: 1299 };
    const small: WatchSnapshot = { text: "$1,310", hash: "x", value: 1310 };
    expect(evaluateWatch(armed, small).changed).toBe(false);
    const big: WatchSnapshot = { text: "$999", hash: "y", value: 999 };
    const ch = evaluateWatch(armed, big);
    expect(ch.changed).toBe(true);
    expect(ch.percent).toBeCloseTo(-23.09, 1);
    expect(ch.reason).toContain("-23.09%");
  });
  test("price watch errors when no number is present", () => {
    expect(() => snapshotFromHtml(PAGE, { kind: "price", cssSelector: "#title" })).toThrow(/No number/);
    expect(() => snapshotFromHtml(PAGE, { kind: "price", cssSelector: ".nope" })).toThrow(/matched nothing/);
  });
  test("web_change watch ignores volatile timestamps but catches real edits", () => {
    const item: WatchItem = { id: "w2", url: "https://x.test", kind: "web_change", cssSelector: "main", createdAt: 0 };
    const s1 = snapshotFromHtml(PAGE, item);
    const armed = { ...item, lastHash: s1.hash, lastText: s1.text };
    const s2 = snapshotFromHtml(PAGE.replace("10:42 am, 3 minutes ago", "11:07 am, 1 minute ago"), item);
    expect(evaluateWatch(armed, s2).changed).toBe(false);
    const s3 = snapshotFromHtml(PAGE.replace("In stock.", "Sold out."), item);
    const ch = evaluateWatch(armed, s3);
    expect(ch.changed).toBe(true);
    expect(summarizeTextDiff(armed.lastText, s3.text)).toContain("+ Sold out.");
    expect(summarizeTextDiff(armed.lastText, s3.text)).toContain("- In stock.");
  });
});

describe("pollWatches", () => {
  test("emits watch.changed with before/after and keeps price reference on sub-threshold moves", async () => {
    const price: WatchItem = { id: "p", url: "https://shop.test", kind: "price", threshold: 10, createdAt: 0, lastHash: "h0", lastValue: 100, lastText: "100" };
    const page: WatchItem = { id: "g", url: "https://news.test", kind: "web_change", createdAt: 0, lastHash: hashText("old text"), lastText: "old text" };
    const broken: WatchItem = { id: "b", url: "https://down.test", kind: "web_change", createdAt: 0 };
    const snaps: Record<string, () => WatchSnapshot> = {
      p: () => ({ text: "105", hash: hashText("105"), value: 105 }),
      g: () => ({ text: "new text", hash: hashText("new text"), value: null }),
      b: () => {
        throw new Error("HTTP 503");
      },
    };
    const r = await pollWatches([price, page, broken], async (w) => snaps[w.id]!(), 1000);
    expect(r.events).toHaveLength(1);
    const ev = r.events[0]!;
    expect(ev.type).toBe("watch.changed");
    expect(ev.title).toBe("news.test changed");
    expect(ev.data?.diff).toContain("+ new text");
    expect(ev.fingerprint).toBe(`watch.changed:g:${hashText("new text")}`);
    const p = r.items.find((i) => i.id === "p")!;
    expect(p.lastValue).toBe(100); // reference kept (5% < 10%)
    expect(p.lastCheckedAt).toBe(1000);
    const g = r.items.find((i) => i.id === "g")!;
    expect(g.lastText).toBe("new text");
    expect(g.changeCount).toBe(1);
    const b = r.items.find((i) => i.id === "b")!;
    expect(b.lastError).toBe("HTTP 503");
    expect(b.lastHash).toBeUndefined();
  });

  test("first poll of an unarmed watch sets a baseline silently", async () => {
    const fresh: WatchItem = { id: "f", url: "https://x.test", kind: "price", createdAt: 0 };
    const r = await pollWatches([fresh], async () => ({ text: "$5", hash: hashText("5"), value: 5 }));
    expect(r.events).toHaveLength(0);
    expect(r.items[0]!.lastValue).toBe(5);
  });
});
