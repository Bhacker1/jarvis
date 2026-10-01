import { describe, expect, test } from "bun:test";
import { readSeen, rememberSeen, SEEN_CAP, unseen } from "../seen";

describe("seen-id memory (email inbound dedupe)", () => {
  test("readSeen tolerates garbage and dedupes", () => {
    expect(readSeen(null)).toEqual([]);
    expect(readSeen("x")).toEqual([]);
    expect(readSeen(["a", 1, "", "a", "b"])).toEqual(["a", "b"]);
  });

  test("rememberSeen appends, dedupes and keeps the newest `cap` ids", () => {
    let seen: string[] = [];
    for (let i = 0; i < 250; i++) seen = rememberSeen(seen, [`m${i}`]);
    expect(seen.length).toBe(SEEN_CAP);
    expect(seen[0]).toBe("m50");
    expect(seen[seen.length - 1]).toBe("m249");
    expect(rememberSeen(["a", "b"], ["a"], 5)).toEqual(["b", "a"]); // re-seen id moves to newest
    expect(rememberSeen(["a", "b", "c"], ["d", "e"], 3)).toEqual(["c", "d", "e"]);
  });

  test("unseen returns only new ids, in order, without duplicates", () => {
    expect(unseen(["a", "b"], ["b", "c", "a", "d", "c"])).toEqual(["c", "d"]);
    expect(unseen(undefined, ["x"])).toEqual(["x"]);
    expect(unseen(["x"], ["x"])).toEqual([]);
  });
});
