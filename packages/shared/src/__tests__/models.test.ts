// Model catalog is the single source of truth: the defaults come from it, and no
// other source file may hardcode a Claude model id.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_FAST_MODEL, DEFAULT_MODEL, MODEL_CATALOG, findModel } from "../models";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");
const SCAN_ROOTS = ["apps", "packages"];
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "out", "build", "release", "__tests__", ".turbo", "coverage"]);
const SOURCE_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const MODELS_FILE = path.join(REPO_ROOT, "packages/shared/src/models.ts");
/** A quoted model id such as "claude-opus-5-5" / 'claude-3-5-haiku' / `claude-sonnet-…`. */
const MODEL_LITERAL = /["'`]claude-(?:opus|sonnet|haiku|fable|instant|\d)[\w.-]*["'`]/;

function* sourceFiles(dir: string): Generator<string> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) yield* sourceFiles(full);
    } else if (e.isFile() && SOURCE_EXT.test(e.name) && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(e.name)) {
      yield full;
    }
  }
}

describe("model catalog", () => {
  test("defaults are catalog entries; ids are unique", () => {
    const ids = MODEL_CATALOG.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(DEFAULT_MODEL);
    expect(ids).toContain(DEFAULT_FAST_MODEL);
    expect(ids).toContain("claude-sonnet-5-5");
    expect(DEFAULT_MODEL).toBe("claude-opus-5-5");
    expect(DEFAULT_FAST_MODEL).toBe("claude-haiku-5-5");
    expect(findModel(DEFAULT_FAST_MODEL)?.supportsEffort).toBe(true);
    // Haiku has no server-side refusal fallback: the provider must not send `fallbacks` for it.
    expect(findModel(DEFAULT_FAST_MODEL)?.supportsFallbacks).toBe(false);
    expect(findModel(DEFAULT_MODEL)?.supportsEffort).toBe(true);
    expect(findModel(DEFAULT_MODEL)?.supportsFallbacks).toBe(true);
    expect(findModel("claude-fable-5-2")?.tier).toBe("frontier");
    expect(findModel("claude-haiku-4-5")?.supportsEffort).toBe(false);
    expect(MODEL_CATALOG.every((m) => m.note.length > 0)).toBe(true);
    expect(findModel("claude-unknown-9")).toBeUndefined();
  });

  test("no hardcoded claude model ids outside models.ts and tests", () => {
    const offenders: string[] = [];
    for (const root of SCAN_ROOTS) {
      for (const file of sourceFiles(path.join(REPO_ROOT, root))) {
        if (file === MODELS_FILE) continue;
        const lines = fs.readFileSync(file, "utf8").split("\n");
        lines.forEach((line, i) => {
          if (MODEL_LITERAL.test(line)) offenders.push(`${path.relative(REPO_ROOT, file)}:${i + 1}: ${line.trim()}`);
        });
      }
    }
    expect(offenders).toEqual([]);
  });
});
