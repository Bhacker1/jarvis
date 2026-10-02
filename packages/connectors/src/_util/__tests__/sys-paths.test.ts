import { describe, expect, test } from "bun:test";
import { expandPath, formatBytes, isProtectedPath, isSensitiveUserPath, isWithin, tildify } from "../sys-paths";

const home = "/Users/tester";

describe("expandPath", () => {
  test("tilde forms", () => {
    expect(expandPath("~", { home })).toBe(home);
    expect(expandPath("~/Desktop/a.txt", { home })).toBe("/Users/tester/Desktop/a.txt");
    expect(expandPath("~bob/x", { home })).toBe("/Users/bob/x");
  });
  test("$HOME forms", () => {
    expect(expandPath("$HOME/Documents", { home })).toBe("/Users/tester/Documents");
    expect(expandPath("${HOME}/Documents", { home })).toBe("/Users/tester/Documents");
  });
  test("relative resolves against home by default, cwd when given", () => {
    expect(expandPath("Desktop", { home })).toBe("/Users/tester/Desktop");
    expect(expandPath("src/x.ts", { home, cwd: "/tmp/proj" })).toBe("/tmp/proj/src/x.ts");
  });
  test("normalises dots and strips quotes", () => {
    expect(expandPath("/a/b/../c/./d", { home })).toBe("/a/c/d");
    expect(expandPath('"~/My Docs"', { home })).toBe("/Users/tester/My Docs");
    expect(expandPath("", { home })).toBe(home);
  });
});

describe("tildify / isWithin", () => {
  test("tildify", () => {
    expect(tildify("/Users/tester/x", home)).toBe("~/x");
    expect(tildify(home, home)).toBe("~");
    expect(tildify("/etc/hosts", home)).toBe("/etc/hosts");
    expect(tildify("/Users/testerson/x", home)).toBe("/Users/testerson/x");
  });
  test("isWithin", () => {
    expect(isWithin("/a/b", "/a/b/c")).toBe(true);
    expect(isWithin("/a/b", "/a/b")).toBe(true);
    expect(isWithin("/a/b", "/a/bc")).toBe(false);
    expect(isWithin("/a/b/", "/a/b/c/")).toBe(true);
  });
});

describe("isProtectedPath", () => {
  test("roots and system trees are protected", () => {
    for (const p of ["/", "/System", "/usr/bin/ls", "/etc/hosts", "/Library/Preferences/x", "/Applications", home, home + "/"]) {
      expect(isProtectedPath(p, home)).toBe(true);
    }
  });
  test("user files are not", () => {
    for (const p of [home + "/Desktop/a.txt", home + "/Library/Caches/x", "/tmp/x", "/Users/Shared/x", "/Applications/Foo.app"]) {
      expect(isProtectedPath(p, home)).toBe(false);
    }
  });
});

describe("formatBytes", () => {
  test("units", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(24 * 1024 ** 3)).toBe("24.0 GiB");
    expect(formatBytes(-1)).toBe("?");
  });
});

describe("isSensitiveUserPath", () => {
  const dataDir = home + "/.jarvis2";
  test("data dir, ~/Library and dotfiles are sensitive", () => {
    for (const p of [dataDir, dataDir + "/secret.key", home + "/Library/LaunchAgents/evil.plist", home + "/.zshrc", home + "/.ssh/authorized_keys", home + "/.config/x/y"]) {
      expect(isSensitiveUserPath(p, { home, dataDir })).toBe(true);
    }
  });
  test("ordinary user dirs are not", () => {
    for (const p of [home + "/Desktop/a.txt", home + "/Documents/.hidden", home + "/Projects/x/.env", "/tmp/x", "/Users/Shared/x"]) {
      expect(isSensitiveUserPath(p, { home, dataDir })).toBe(false);
    }
  });
});
