import { describe, expect, test } from "bun:test";
import type { Approval } from "@jarvis/shared";
import { unwrapApproval } from "../ws";

const approval = { id: "ap_1", status: "pending" } as unknown as Approval;

describe("unwrapApproval", () => {
  test("unwraps the daemon's { approval } envelope", () => {
    expect(unwrapApproval({ approval })).toBe(approval);
  });
  test("accepts a bare Approval", () => {
    expect(unwrapApproval(approval)).toBe(approval);
  });
  test("rejects payloads without an id", () => {
    expect(unwrapApproval({ approval: {} })).toBeUndefined();
    expect(unwrapApproval({})).toBeUndefined();
    expect(unwrapApproval(undefined)).toBeUndefined();
    expect(unwrapApproval("nope")).toBeUndefined();
  });
});
