import { describe, expect, test } from "bun:test";
import { formatBars, formatQuote, isStooqChallenge, parseStooqHistory, parseStooqQuote, parseYahooChart, px, splitCsvLine, toStooqSymbol, toYahooSymbol } from "../stocks";

describe("Stooq CSV", () => {
  test("quote row", () => {
    const csv = "Symbol,Date,Time,Open,High,Low,Close,Volume\r\nAAPL.US,2026-09-30,22:00:05,254.86,257.84,253.75,254.63,38654201\r\n";
    const q = parseStooqQuote(csv);
    expect(q).toEqual({ symbol: "AAPL.US", date: "2026-09-30", time: "22:00:05", open: 254.86, high: 257.84, low: 253.75, close: 254.63, volume: 38654201, source: "stooq" });
  });
  test("N/D (unknown symbol) → null", () => {
    expect(parseStooqQuote("Symbol,Date,Time,Open,High,Low,Close,Volume\nFOO.US,N/D,N/D,N/D,N/D,N/D,N/D,N/D\n")).toBeNull();
    expect(parseStooqQuote("")).toBeNull();
    expect(parseStooqQuote("Symbol,Date\n")).toBeNull();
  });
  test("history rows skip garbage and keep order", () => {
    const csv = "Date,Open,High,Low,Close,Volume\n2026-09-29,250,255,249,254,1000\n2026-09-30,254,258,253,257,2000\nNo data\n";
    const bars = parseStooqHistory(csv);
    expect(bars).toHaveLength(2);
    expect(bars[0]!.date).toBe("2026-09-29");
    expect(bars[1]!.close).toBe(257);
    expect(parseStooqHistory("Date,Open\n")).toEqual([]);
  });
  test("anti-bot challenge page is recognised, CSV is not", () => {
    expect(isStooqChallenge('<!DOCTYPE html><html><head></head><body><noscript>This site requires JavaScript to verify your browser.</noscript>')).toBe(true);
    expect(isStooqChallenge("Symbol,Date,Time,Open\nAAPL.US,2026-09-30,22:00,1")).toBe(false);
    expect(parseStooqHistory("<!DOCTYPE html><html><body>challenge</body></html>")).toEqual([]);
  });
  test("px trims float noise", () => {
    expect(px(330.79998779296875)).toBe("330.8");
    expect(px(0.123456)).toBe("0.1235");
    expect(px(null)).toBe("n/a");
    expect(px(257)).toBe("257");
  });
  test("splitCsvLine tolerates quotes", () => {
    expect(splitCsvLine('a,"b,c", d ')).toEqual(["a", "b,c", "d"]);
  });
  test("symbol mapping", () => {
    expect(toStooqSymbol("AAPL")).toBe("aapl.us");
    expect(toStooqSymbol("^SPX")).toBe("^spx");
    expect(toStooqSymbol("VOD.UK")).toBe("vod.uk");
    expect(toStooqSymbol("eurusd")).toBe("eurusd");
    expect(toYahooSymbol("aapl.us")).toBe("AAPL");
    expect(toYahooSymbol("MSFT")).toBe("MSFT");
  });
});

describe("Yahoo chart JSON", () => {
  const payload = {
    chart: {
      result: [
        {
          meta: { symbol: "AAPL", currency: "USD", regularMarketPrice: 255.1, previousClose: 254.63, regularMarketTime: 1790000000, shortName: "Apple Inc." },
          timestamp: [1789900000, 1789986400],
          indicators: { quote: [{ open: [250, 254], high: [255, 258], low: [249, 253], close: [254, 257], volume: [1000, null] }] },
        },
      ],
      error: null,
    },
  };
  test("bars + quote from meta", () => {
    const { quote, bars } = parseYahooChart(payload);
    expect(bars).toHaveLength(2);
    expect(bars[1]).toMatchObject({ open: 254, high: 258, low: 253, close: 257, volume: null });
    expect(bars[0]!.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(quote).toMatchObject({ symbol: "AAPL", close: 255.1, previousClose: 254.63, currency: "USD", name: "Apple Inc.", source: "yahoo" });
  });
  test("empty result", () => {
    expect(parseYahooChart({ chart: { result: [] } })).toEqual({ quote: null, bars: [] });
    expect(parseYahooChart({})).toEqual({ quote: null, bars: [] });
  });
});

describe("formatting", () => {
  test("formatQuote shows change vs previous close", () => {
    const text = formatQuote({ symbol: "AAPL", date: "2026-09-30", open: 254, high: 258, low: 253, close: 257, volume: 1_500_000, source: "yahoo", currency: "USD", previousClose: 250 });
    expect(text).toContain("AAPL: 257 USD (+7.00, +2.80% vs prev close)");
    expect(text).toContain("volume 1.5M");
  });
  test("formatBars period change", () => {
    const text = formatBars("aapl", [
      { date: "2026-09-29", open: 1, high: 2, low: 1, close: 100, volume: 1 },
      { date: "2026-09-30", open: 1, high: 3, low: 0.5, close: 110, volume: 1 },
    ], "stooq");
    expect(text).toContain("AAPL daily history 2026-09-29 → 2026-09-30 (2 bars, stooq): 100 → 110 (+10.00%), range 0.5–3");
    expect(formatBars("x", [], "stooq")).toBe("No history for x.");
  });
});
