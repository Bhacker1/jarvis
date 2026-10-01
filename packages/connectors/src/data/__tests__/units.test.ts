import { describe, expect, test } from "bun:test";
import { convertUnits, findUnit, listUnits, parseQuantity, UnitError } from "../units";

const conv = (v: number, a: string, b: string) => convertUnits(v, a, b).result;

describe("convertUnits", () => {
  test("length", () => {
    expect(conv(1, "mi", "km")).toBeCloseTo(1.609344, 6);
    expect(conv(26.2, "miles", "km")).toBeCloseTo(42.165, 3);
    expect(conv(12, "in", "ft")).toBeCloseTo(1, 10);
    expect(conv(1, "m", "cm")).toBeCloseTo(100, 10);
    expect(conv(1, "nautical mile", "m")).toBe(1852);
    expect(conv(6, "feet", "inches")).toBeCloseTo(72, 10);
  });
  test("mass", () => {
    expect(conv(1, "kg", "lb")).toBeCloseTo(2.20462, 4);
    expect(conv(180, "lbs", "kg")).toBeCloseTo(81.6466, 3);
    expect(conv(16, "oz", "lb")).toBeCloseTo(1, 10);
    expect(conv(1, "stone", "lb")).toBeCloseTo(14, 10);
    expect(conv(1, "t", "kg")).toBe(1000);
  });
  test("temperature with offsets", () => {
    expect(conv(100, "°C", "°F")).toBeCloseTo(212, 10);
    expect(conv(32, "F", "C")).toBeCloseTo(0, 10);
    expect(conv(-40, "fahrenheit", "celsius")).toBeCloseTo(-40, 10);
    expect(conv(0, "K", "°C")).toBeCloseTo(-273.15, 10);
    expect(conv(300, "kelvin", "F")).toBeCloseTo(80.33, 2);
    expect(conv(72, "deg F", "deg C")).toBeCloseTo(22.222, 3);
  });
  test("time", () => {
    expect(conv(90, "min", "h")).toBeCloseTo(1.5, 10);
    expect(conv(1, "week", "days")).toBe(7);
    expect(conv(2, "h", "s")).toBe(7200);
    expect(conv(1500, "ms", "s")).toBeCloseTo(1.5, 10);
    expect(conv(1, "year", "days")).toBeCloseTo(365.2425, 4);
  });
  test("data: decimal vs binary, bits vs bytes (case sensitive)", () => {
    expect(conv(1, "GiB", "MB")).toBeCloseTo(1073.741824, 6);
    expect(conv(1, "GB", "GiB")).toBeCloseTo(0.931323, 5);
    expect(conv(1, "MB", "Mb")).toBeCloseTo(8, 10);
    expect(conv(100, "Mbit", "MB")).toBeCloseTo(12.5, 10);
    expect(conv(1, "B", "bit")).toBe(8);
    expect(conv(1.5, "TB", "GB")).toBeCloseTo(1500, 10);
  });
  test("volume, area, speed", () => {
    expect(conv(1, "gal", "l")).toBeCloseTo(3.78541, 4);
    expect(conv(1, "cup", "ml")).toBeCloseTo(236.588, 2);
    expect(conv(1, "ha", "acre")).toBeCloseTo(2.47105, 4);
    expect(conv(1000, "sq ft", "m2")).toBeCloseTo(92.903, 2);
    expect(conv(60, "mph", "km/h")).toBeCloseTo(96.5606, 3);
    expect(conv(10, "knots", "mph")).toBeCloseTo(11.5078, 3);
  });
  test("reports display units and category", () => {
    const c = convertUnits(1, "miles", "kilometres");
    expect(c).toMatchObject({ from: "mi", to: "km", category: "length", value: 1 });
  });
});

describe("errors", () => {
  test("unknown and incompatible units", () => {
    expect(() => convertUnits(1, "parsecs", "m")).toThrow(UnitError);
    expect(() => convertUnits(1, "parsecs", "m")).toThrow(/Unknown unit "parsecs"/);
    expect(() => convertUnits(1, "kg", "m")).toThrow(/Cannot convert mass \(kg\) to length \(m\)/);
    expect(() => convertUnits(Number.NaN, "kg", "g")).toThrow(/finite/);
  });
});

describe("findUnit / listUnits / parseQuantity", () => {
  test("lookup variants", () => {
    expect(findUnit("KM")?.display).toBe("km");
    expect(findUnit("Kilometers")?.display).toBe("km");
    expect(findUnit("°f")?.display).toBe("°F");
    expect(findUnit("degrees celsius")?.display).toBe("°C");
    expect(findUnit("sq ft")?.display).toBe("ft2");
    expect(findUnit("Mb")?.display).toBe("Mbit");
    expect(findUnit("MB")?.display).toBe("MB");
    expect(findUnit("nope")).toBeNull();
  });
  test("listUnits groups by category", () => {
    const all = listUnits();
    expect(Object.keys(all).sort()).toEqual(["area", "data", "length", "mass", "speed", "temperature", "time", "volume"]);
    expect(listUnits("temperature")).toEqual({ temperature: ["°C", "°F", "K"] });
  });
  test("parseQuantity", () => {
    expect(parseQuantity("26.2 miles")).toEqual({ value: 26.2, unit: "miles" });
    expect(parseQuantity("1,500ms")).toEqual({ value: 1500, unit: "ms" });
    expect(parseQuantity("-40 °F")).toEqual({ value: -40, unit: "°F" });
    expect(parseQuantity("miles")).toBeNull();
  });
});
