import { describe, expect, test } from "bun:test";
import { ProtocolTrigger, UpdateProtocolBody, UpdateProtocolRequest } from "../protocols";

describe("ProtocolTrigger", () => {
  test("cron accepts @aliases as well as 5-field expressions", () => {
    expect(ProtocolTrigger.safeParse({ type: "cron", expr: "@daily" }).success).toBe(true);
    expect(ProtocolTrigger.safeParse({ type: "cron", expr: "0 8 * * 1-5" }).success).toBe(true);
    expect(ProtocolTrigger.safeParse({ type: "cron", expr: "" }).success).toBe(false);
  });
});

describe("UpdateProtocolRequest (PATCH body)", () => {
  test("accepts the patchable keys", () => {
    const body = { name: "n", goal: "g", kind: "toolchain", policy: "auto", report: true, trigger: { type: "cron", expr: "@hourly" } };
    expect(UpdateProtocolRequest.safeParse(body).success).toBe(true);
    expect(UpdateProtocolBody.safeParse(body).success).toBe(true);
  });
  test("is strict: status / createdBy / unknown keys are rejected like the daemon route", () => {
    for (const extra of [{ status: "active" }, { createdBy: "agent" }, { bogus: 1 }]) {
      expect(UpdateProtocolRequest.safeParse({ name: "n", ...extra }).success).toBe(false);
      expect(UpdateProtocolBody.safeParse({ name: "n", ...extra }).success).toBe(false);
    }
  });
  test("wire body keeps definition/trigger lenient for daemon-side normalisation", () => {
    expect(UpdateProtocolBody.safeParse({ trigger: "every day at 8" }).success).toBe(true);
    expect(UpdateProtocolRequest.safeParse({ trigger: "every day at 8" }).success).toBe(false);
  });
});
