// Node tokens: minted once, stored only as sha256, verified in constant time.
import { describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { NODE_TOKENS_SETTING } from "@jarvis/shared";
import { bearerToken, generateNodeToken, hashNodeToken, listNodeTokenRecords, listNodeTokens, mintNodeToken, NodeTokenNameTakenError, revokeNodeToken, TOKEN_PATTERN, touchNodeToken, verifyNodeToken, type TokenSettings } from "../tokens";

function memSettings(): TokenSettings & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return { map, get: (k) => map.get(k) ?? null, set: (k, v) => void map.set(k, v) };
}

describe("node tokens", () => {
  test("generateNodeToken is prefixed, long and random", () => {
    const a = generateNodeToken();
    const b = generateNodeToken();
    expect(a).toMatch(TOKEN_PATTERN);
    expect(a.length).toBeGreaterThan(40);
    expect(a).not.toBe(b);
  });

  test("hashNodeToken is sha256 hex", () => {
    const t = "jnt_abc";
    expect(hashNodeToken(t)).toBe(crypto.createHash("sha256").update(t).digest("hex"));
    expect(hashNodeToken(t)).toMatch(/^[0-9a-f]{64}$/);
  });

  test("mint stores ONLY the hash under nodes.tokens and returns the plaintext once", () => {
    const s = memSettings();
    const { token, record } = mintNodeToken("macbook", s, 1000);
    expect(record.name).toBe("macbook");
    expect(record.hash).toBe(hashNodeToken(token));
    expect(record.createdAt).toBe(1000);
    expect(record.lastUsedAt).toBeNull();
    const stored = JSON.stringify(s.map.get(NODE_TOKENS_SETTING));
    expect(stored).not.toContain(token);
    expect(stored).toContain(record.hash);
    // API view never includes the hash either
    const view = listNodeTokens(s);
    expect(view).toEqual([{ id: record.id, name: "macbook", createdAt: 1000, lastUsedAt: null, online: false }]);
    expect(JSON.stringify(view)).not.toContain(record.hash);
  });

  test("names are validated and unique", () => {
    const s = memSettings();
    mintNodeToken("macbook", s);
    expect(() => mintNodeToken("macbook", s)).toThrow(NodeTokenNameTakenError);
    expect(() => mintNodeToken("Mac Book", s)).toThrow(TypeError);
    expect(() => mintNodeToken("", s)).toThrow(TypeError);
    expect(listNodeTokenRecords(s)).toHaveLength(1);
  });

  test("verify finds the record for the right token only", () => {
    const s = memSettings();
    const a = mintNodeToken("a", s);
    const b = mintNodeToken("b", s);
    expect(verifyNodeToken(a.token, s)?.id).toBe(a.record.id);
    expect(verifyNodeToken(b.token, s)?.id).toBe(b.record.id);
    expect(verifyNodeToken(`${a.token}x`, s)).toBeNull();
    expect(verifyNodeToken("jnt_" + "A".repeat(43), s)).toBeNull();
    expect(verifyNodeToken("not-a-token", s)).toBeNull();
    expect(verifyNodeToken(null, s)).toBeNull();
    // the stored hash itself is not a valid credential
    expect(verifyNodeToken(a.record.hash, s)).toBeNull();
  });

  test("revoke removes the record; the token stops verifying", () => {
    const s = memSettings();
    const { token, record } = mintNodeToken("a", s);
    expect(revokeNodeToken(record.id, s)?.name).toBe("a");
    expect(revokeNodeToken(record.id, s)).toBeNull();
    expect(verifyNodeToken(token, s)).toBeNull();
    expect(listNodeTokens(s)).toEqual([]);
  });

  test("touch updates lastUsedAt; online flag comes from the caller", () => {
    const s = memSettings();
    const { record } = mintNodeToken("a", s);
    touchNodeToken(record.id, s, 5000);
    expect(listNodeTokens(s)[0]!.lastUsedAt).toBe(5000);
    expect(listNodeTokens(s, new Set([record.id]))[0]!.online).toBe(true);
  });

  test("corrupt settings rows are ignored", () => {
    const s = memSettings();
    s.set(NODE_TOKENS_SETTING, [{ id: "x" }, null, { id: "y", name: "y", hash: "nothex" }, "junk"]);
    expect(listNodeTokenRecords(s)).toEqual([]);
    const { record } = mintNodeToken("ok", s);
    expect(listNodeTokenRecords(s).map((r) => r.id)).toEqual([record.id]);
  });

  test("bearerToken parses the Authorization header", () => {
    expect(bearerToken("Bearer jnt_abc")).toBe("jnt_abc");
    expect(bearerToken("bearer   jnt_abc  ")).toBe("jnt_abc");
    expect(bearerToken("Basic xyz")).toBeNull();
    expect(bearerToken(undefined)).toBeNull();
  });
});
