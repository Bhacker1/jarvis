import { describe, expect, test } from "bun:test";
import { prefixedId, randomString, shortId, ulid, ulidTime } from "../util/ids";

describe("ids", () => {
  test("shortId default length and alphabet", () => {
    const id = shortId();
    expect(id).toHaveLength(10);
    expect(/^[a-z0-9]+$/.test(id)).toBe(true);
    expect(shortId(4)).toHaveLength(4);
    expect(new Set(Array.from({ length: 100 }, () => shortId())).size).toBe(100);
  });

  test("randomString validates its arguments", () => {
    expect(() => randomString("a", 4)).toThrow(RangeError);
    expect(() => randomString("ab", 0)).toThrow(RangeError);
    expect(randomString("ab", 8)).toMatch(/^[ab]{8}$/);
  });

  test("ulid is 26 chars, time-sortable and monotonic within a millisecond", () => {
    const a = ulid(1_700_000_000_000);
    const b = ulid(1_700_000_000_000);
    const c = ulid(1_700_000_000_001);
    expect(a).toHaveLength(26);
    expect(a < b).toBe(true);
    expect(b < c).toBe(true);
    expect(ulidTime(a)).toBe(1_700_000_000_000);
    expect(ulidTime(c)).toBe(1_700_000_000_001);
    expect(/^[0-9A-HJKMNP-TV-Z]{26}$/.test(a)).toBe(true);
  });

  test("ulid rejects bad timestamps; ulidTime rejects bad input", () => {
    expect(() => ulid(-1)).toThrow(RangeError);
    expect(() => ulid(Number.NaN)).toThrow(RangeError);
    expect(() => ulidTime("short")).toThrow(RangeError);
  });

  test("prefixedId", () => {
    const id = prefixedId("appr", 1_700_000_000_000);
    expect(id.startsWith("appr_")).toBe(true);
    expect(id).toHaveLength(5 + 26);
  });
});
