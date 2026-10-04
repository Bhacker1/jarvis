// sendTelegramVoice: multipart upload to the Bot API sendVoice endpoint with an injected fetch.
import { describe, expect, test } from "bun:test";
import { sendTelegramChatAction, sendTelegramVoice } from "../telegram";

const token = "123456:SECRET-TOKEN";
const ogg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 2, 7, 9]);

function stubFetch(reply: { status?: number; json?: unknown; raw?: string }) {
  const seen: { url: string; init: RequestInit }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    seen.push({ url, init: init ?? {} });
    const body = reply.raw ?? JSON.stringify(reply.json ?? { ok: true, result: { message_id: 77 } });
    return new Response(body, { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { seen, fetchFn };
}

describe("sendTelegramVoice", () => {
  test("POSTs multipart/form-data with the voice part (reply.ogg, audio/ogg) and a rounded duration", async () => {
    const { seen, fetchFn } = stubFetch({});
    const id = await sendTelegramVoice(token, 4242, ogg, { durationSec: 7.4, fetchFn });
    expect(id).toBe(77);
    expect(seen.length).toBe(1);
    expect(seen[0]!.url).toBe(`https://api.telegram.org/bot${token}/sendVoice`);
    expect(seen[0]!.init.method).toBe("POST");
    const form = seen[0]!.init.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get("chat_id")).toBe("4242");
    expect(form.get("duration")).toBe("7");
    const part = form.get("voice") as File;
    expect(part).toBeInstanceOf(Blob);
    expect(part.name).toBe("reply.ogg");
    expect(part.type).toBe("audio/ogg");
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(ogg);
  });

  test("sub-second clips still declare 1 s; no duration → no field; caption is passed through", async () => {
    const { seen, fetchFn } = stubFetch({});
    await sendTelegramVoice(token, "4242", ogg, { durationSec: 0.3, caption: "spoken", fetchFn });
    const form = seen[0]!.init.body as FormData;
    expect(form.get("duration")).toBe("1");
    expect(form.get("caption")).toBe("spoken");
    await sendTelegramVoice(token, "4242", ogg, { fetchFn });
    expect((seen[1]!.init.body as FormData).get("duration")).toBeNull();
  });

  test("surfaces the API's description and HTTP failures without leaking the token", async () => {
    const api = stubFetch({ status: 403, json: { ok: false, error_code: 403, description: "Forbidden: VOICE_MESSAGES_FORBIDDEN" } });
    const err = await sendTelegramVoice(token, 1, ogg, { fetchFn: api.fetchFn }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("Telegram sendVoice failed: Forbidden: VOICE_MESSAGES_FORBIDDEN");
    const http = stubFetch({ status: 502, raw: "<html>bad gateway</html>" });
    await expect(sendTelegramVoice(token, 1, ogg, { fetchFn: http.fetchFn })).rejects.toThrow(/HTTP 502/);
    const net = (async () => {
      throw new Error(`fetch failed for https://api.telegram.org/bot${token}/sendVoice`);
    }) as unknown as typeof fetch;
    const e2 = await sendTelegramVoice(token, 1, ogg, { fetchFn: net }).catch((e: Error) => e);
    expect((e2 as Error).message).toContain("<token>");
    expect((e2 as Error).message).not.toContain("SECRET-TOKEN");
    await expect(sendTelegramVoice(token, 1, new Uint8Array(0), { fetchFn: api.fetchFn })).rejects.toThrow(/empty audio/);
  });
});

describe("sendTelegramChatAction", () => {
  test("calls sendChatAction with the action (via the JSON Bot API)", async () => {
    const realFetch = globalThis.fetch;
    const seen: { url: string; body: unknown }[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seen.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      expect(await sendTelegramChatAction(token, 4242, "record_voice")).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(seen[0]!.url).toBe(`https://api.telegram.org/bot${token}/sendChatAction`);
    expect(seen[0]!.body).toEqual({ chat_id: 4242, action: "record_voice" });
  });
});
