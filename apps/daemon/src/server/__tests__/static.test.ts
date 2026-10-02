import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveStaticFile } from "../static";

describe("resolveStaticFile", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-static-"));
  fs.mkdirSync(path.join(root, "_next/static/chunks"), { recursive: true });
  fs.writeFileSync(path.join(root, "index.html"), "<html/>");
  fs.writeFileSync(path.join(root, "_next/static/chunks/153q_lrf05qt..js"), "x");
  fs.writeFileSync(path.join(os.tmpdir(), "jarvis-static-secret.txt"), "s");

  test("serves file names that merely contain '..'", () => {
    expect(resolveStaticFile(root, "/_next/static/chunks/153q_lrf05qt..js")).toEndWith("153q_lrf05qt..js");
  });
  test("still blocks traversal segments", () => {
    expect(resolveStaticFile(root, "/../jarvis-static-secret.txt")).toBeNull();
    expect(resolveStaticFile(root, "/_next/../../jarvis-static-secret.txt")).toBeNull();
    expect(resolveStaticFile(root, "/%2e%2e/jarvis-static-secret.txt")).toBeNull();
  });
  test("root → index.html", () => {
    expect(resolveStaticFile(root, "/")).toEndWith("index.html");
  });
});
