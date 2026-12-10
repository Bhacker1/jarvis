import { afterEach, describe, expect, test } from "bun:test";
// `_fixtures` must be the first project import: it pins the DB to :memory: before anything reaches db/client.
import { repo } from "../../connectors/__tests__/_fixtures";

const { jobArgs, LEAN_PROMPT, LEAD_PROMPT } = await import("../engine");

afterEach(() => {
  repo.setSetting("jobs.team", null);
  repo.setSetting("jobs.effort", null);
});

describe("jobArgs", () => {
  test("solo job gets the lean rules only", () => {
    repo.setSetting("jobs.team", { enabled: false });
    expect(jobArgs()).toEqual(["--append-system-prompt", LEAN_PROMPT]);
  });

  test("effort setting is passed through", () => {
    repo.setSetting("jobs.effort", "high");
    expect(jobArgs().slice(0, 2)).toEqual(["--effort", "high"]);
  });

  test("team job: one system prompt with lead + lean rules", () => {
    repo.setSetting("jobs.team", { enabled: true, workerModel: "w" });
    const a = jobArgs();
    expect(a.filter((x) => x === "--append-system-prompt").length).toBe(1);
    expect(a[a.length - 1]).toBe(`${LEAD_PROMPT}\n\n${LEAN_PROMPT}`);
    expect(a).toContain("--agents");
  });
});
