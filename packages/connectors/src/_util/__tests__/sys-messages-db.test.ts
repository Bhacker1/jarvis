import { describe, expect, test } from "bun:test";
import { appleNsToDate, buildRecentMessagesSql, extractAttributedBodyText, hexToBytes, normaliseMessageRow, sqlQuote } from "../sys-messages-db";

function fakeBlob(text: string, lenMode: "1" | "2" | "4" = "1"): Uint8Array {
  const enc = new TextEncoder();
  const body = enc.encode(text);
  const head = enc.encode("\u0004\u000bstreamtyped…NSMutableAttributedString…NSAttributedString…NSObject…");
  const marker = enc.encode("NSString");
  const after = [0x01, 0x94, 0x84, 0x01, 0x2b];
  let len: number[];
  if (lenMode === "1") len = [body.length];
  else if (lenMode === "2") len = [0x81, body.length & 0xff, body.length >> 8];
  else len = [0x82, body.length & 0xff, (body.length >> 8) & 0xff, (body.length >> 16) & 0xff, (body.length >> 24) & 0xff];
  const tail = enc.encode("\u0086\u0084\u0002iI\u0001\u0012\u0092\u0084\u0084\u0084\fNSDictionary");
  return new Uint8Array([...head, ...marker, ...after, ...len, ...body, ...tail]);
}

describe("extractAttributedBodyText", () => {
  test("1-byte length", () => {
    expect(extractAttributedBodyText(fakeBlob("Hey, are we still on for 7?"))).toBe("Hey, are we still on for 7?");
  });
  test("2-byte length (long message)", () => {
    const long = "x".repeat(300) + " end";
    expect(extractAttributedBodyText(fakeBlob(long, "2"))).toBe(long);
  });
  test("4-byte length", () => {
    expect(extractAttributedBodyText(fakeBlob("four", "4"))).toBe("four");
  });
  test("unicode + attachment placeholder", () => {
    expect(extractAttributedBodyText(fakeBlob("￼ Look at this 🎉"))).toBe("Look at this 🎉");
  });
  test("garbage → null", () => {
    expect(extractAttributedBodyText(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(extractAttributedBodyText(new TextEncoder().encode("no marker here at all, just text that is long enough"))).toBeNull();
    expect(extractAttributedBodyText(null)).toBeNull();
  });
});

describe("appleNsToDate", () => {
  test("nanoseconds since 2001", () => {
    // 2026-01-01T00:00:00Z = 1767225600 unix → minus 978307200 = 788918400 s
    expect(appleNsToDate(788918400 * 1e9)!.toISOString()).toBe("2026-01-01T00:00:00.000Z");
  });
  test("seconds (legacy) and strings", () => {
    expect(appleNsToDate("788918400")!.toISOString()).toBe("2026-01-01T00:00:00.000Z");
  });
  test("null / zero", () => {
    expect(appleNsToDate(0)).toBeNull();
    expect(appleNsToDate(null)).toBeNull();
  });
});

describe("buildRecentMessagesSql / sqlQuote", () => {
  test("quotes and filters", () => {
    expect(sqlQuote("O'Brien")).toBe("'O''Brien'");
    const sql = buildRecentMessagesSql({ limit: 9999, contact: "mom%", sinceHours: 2, unreadOnly: true });
    expect(sql).toContain("LIMIT 500");
    expect(sql).toContain("'%mom%'");
    expect(sql).toContain("m.is_read = 0");
    expect(sql).toContain("7200");
    expect(sql).not.toContain("%%");
  });
});

describe("normaliseMessageRow", () => {
  test("falls back to attributedBody then attachment marker", () => {
    const hex = Buffer.from(fakeBlob("from body")).toString("hex");
    const base = { rowid: 1, date: 788918400e9, is_from_me: 0, is_read: 0, handle: "+15551234567", chat_name: "", chat_identifier: "+15551234567", has_attachments: 0, service: "iMessage" };
    expect(normaliseMessageRow({ ...base, text: null, body_hex: hex }).text).toBe("from body");
    expect(normaliseMessageRow({ ...base, text: null, body_hex: null, has_attachments: 1 }).text).toBe("[attachment]");
    const m = normaliseMessageRow({ ...base, text: "plain", body_hex: hex, is_from_me: 1 });
    expect(m.text).toBe("plain");
    expect(m.fromMe).toBe(true);
    expect(m.read).toBe(true);
    expect(m.contact).toBe("+15551234567");
  });
  test("hexToBytes rejects odd input", () => {
    expect(hexToBytes("abc")).toBeNull();
    expect(hexToBytes("zz")).toBeNull();
    expect(Array.from(hexToBytes("0aff")!)).toEqual([10, 255]);
  });
});
