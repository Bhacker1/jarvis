import { describe, expect, test } from "bun:test";
import { currentTermWindow } from "../settings";

const dates = { Q1: { begin: "2026-08-27", end: "2026-10-28" }, Q2: { begin: "2026-10-29", end: "2027-01-13" } };

describe("current quarter window", () => {
  test("auto picks the running quarter", () => {
    expect(currentTermWindow({ quarter: "auto", start: null, dates }, "2026-12-10")).toEqual({ label: "Q2", start: "2026-10-29", end: "2027-01-13" });
  });
  test("a chosen quarter wins over the date", () => {
    expect(currentTermWindow({ quarter: "Q1", start: null, dates }, "2026-12-10")?.label).toBe("Q1");
  });
  test("a manual start date overrides, and works without PowerSchool dates", () => {
    expect(currentTermWindow({ quarter: "auto", start: "2026-11-01", dates }, "2026-12-10")?.start).toBe("2026-11-01");
    expect(currentTermWindow({ quarter: "Q3", start: "2027-01-14", dates: {} }, "2027-02-01")).toEqual({ label: "Q3", start: "2027-01-14", end: null });
  });
  test("no dates and no start: no filtering", () => {
    expect(currentTermWindow({ quarter: "auto", start: null, dates: {} }, "2026-12-10")).toBeNull();
  });
});
