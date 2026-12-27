import { afterEach, describe, expect, it, vi } from "vitest";

import { MAX_REQUEST_BODY_BYTES } from "../src/body";
import { CHUNK_LIMIT, TRUNCATION_NOTICE } from "../src/messages";
import { sendRequestRateLimitKey } from "../src/rate-limit";
import {
  createTestContext,
  dispatch,
  mockTelegram,
  seedToken,
  telegramErrorResponse,
  telegramOkResponse,
} from "./helpers";

const TOKEN = "0123456789abcdef0123456789abcdef";

afterEach(() => {
  vi.unstubAllGlobals();
});

async function seededContext() {
  const context = createTestContext();
  await seedToken(context.kv, TOKEN, "424242");
  return context;
}

describe("message push API", () => {
  it("delivers a text/plain POST body verbatim", async () => {
    const { env } = await seededContext();
    const calls = mockTelegram();
    const body = "first line\nsecond line  ";

    const response = await dispatch(
      new Request(`https://push.example/send/${TOKEN}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body,
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      chunks: 1,
      truncated: false,
      format_fallbacks: 0,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.payload).toEqual({
      chat_id: "424242",
      text: body,
    });
  });

  it("treats a POST body without Content-Type as UTF-8 plain text", async () => {
    const { env } = await seededContext();
    const calls = mockTelegram();
    const request = new Request(`https://push.example/send/${TOKEN}`, {
      method: "POST",
      body: new TextEncoder().encode("无 Content-Type 的中文消息"),
    });
    request.headers.delete("content-type");

    const response = await dispatch(request, env);

    expect(response.status).toBe(200);
    expect(request.headers.get("content-type")).toBeNull();
    expect(calls[0]?.payload).toEqual({
      chat_id: "424242",
      text: "无 Content-Type 的中文消息",
    });
  });

  it("delivers JSON with a bold title, parse mode, and notification option", async () => {
    const { env } = await seededContext();
    const calls = mockTelegram();

    const response = await dispatch(
      new Request(`https://push.example/send/${TOKEN}`, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          title: "A&B",
          text: "<strong>done</strong>",
          parse_mode: "HTML",
          disable_notification: true,
        }),
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(calls[0]?.payload).toEqual({
      chat_id: "424242",
      text: "<b>A&amp;B</b>\n\n<strong>done</strong>",
      parse_mode: "HTML",
      disable_notification: true,
    });
  });

  it("makes a title obvious without parse_mode while keeping the body literal", async () => {
    const { env } = await seededContext();
    const calls = mockTelegram();

    const response = await dispatch(
      new Request(`https://push.example/send/${TOKEN}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Deploy", text: "1 < 2 & 3 > 2" }),
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(calls[0]?.payload).toEqual({
      chat_id: "424242",
      text: "<b>Deploy</b>\n\n1 &lt; 2 &amp; 3 &gt; 2",
      parse_mode: "HTML",
    });
  });

  it("supports GET query parameters and POST /send with a Bearer token", async () => {
    const { env } = await seededContext();
    const calls = mockTelegram();

    const getResponse = await dispatch(
      new Request(
        `https://push.example/send/${TOKEN}?title=Status&text=All%20green`,
      ),
      env,
    );
    expect(getResponse.status).toBe(200);
    expect(calls[0]?.payload).toEqual({
      chat_id: "424242",
      text: "<b>Status</b>\n\nAll green",
      parse_mode: "HTML",
    });

    const bearerResponse = await dispatch(
      new Request("https://push.example/send", {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "text/plain",
        },
        body: "Bearer push",
      }),
      env,
    );
    expect(bearerResponse.status).toBe(200);
    expect(calls[1]?.payload).toEqual({
      chat_id: "424242",
      text: "Bearer push",
    });
  });

  it("rejects an unknown token before calling Telegram", async () => {
    const { env, rateLimiter, requestRateLimiter } = await seededContext();
    const calls = mockTelegram();

    const response = await dispatch(
      new Request("https://push.example/send/not-a-real-token", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "hello",
      }),
      env,
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
    expect(await response.json()).toMatchObject({ ok: false });
    expect(calls).toHaveLength(0);
    expect(rateLimiter.calls).toHaveLength(0);
    expect(requestRateLimiter.calls).toHaveLength(1);
  });

  it("rejects /send requests after the per-IP pre-auth limit", async () => {
    const { env, requestRateLimiter } = await seededContext();
    const calls = mockTelegram();
    requestRateLimiter.counts.set(
      sendRequestRateLimitKey("203.0.113.10"),
      120,
    );

    const response = await dispatch(
      new Request(`https://push.example/send/${TOKEN}`, {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          "cf-connecting-ip": "203.0.113.10",
        },
        body: "hello",
      }),
      env,
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(await response.json()).toEqual({
      ok: false,
      error: "Rate limit exceeded: maximum 120 requests per minute per IP",
      retry_after: 60,
      limit: 120,
      period: 60,
    });
    expect(calls).toHaveLength(0);
  });

  it("rejects oversized POST bodies with 413", async () => {
    const { env } = await seededContext();
    const calls = mockTelegram();

    const response = await dispatch(
      new Request(`https://push.example/send/${TOKEN}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "a".repeat(MAX_REQUEST_BODY_BYTES + 1),
      }),
      env,
    );

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      ok: false,
      error: "Request body is too large",
    });
    expect(calls).toHaveLength(0);
  });

  it("rejects unsupported Content-Type with 415", async () => {
    const { env } = await seededContext();
    const calls = mockTelegram();

    const response = await dispatch(
      new Request(`https://push.example/send/${TOKEN}`, {
        method: "POST",
        headers: { "content-type": "application/xml" },
        body: "<message>hello</message>",
      }),
      env,
    );

    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({
      ok: false,
      error: "Unsupported Content-Type 'application/xml'; use text/plain or application/json",
    });
    expect(calls).toHaveLength(0);
  });

  it("allows 30 calls per token per minute and rejects the 31st with HTTP 429", async () => {
    const { env } = await seededContext();
    const calls = mockTelegram();

    for (let index = 0; index < 30; index += 1) {
      const response = await dispatch(
        new Request(`https://push.example/send/${TOKEN}`, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: `message ${index + 1}`,
        }),
        env,
      );
      expect(response.status).toBe(200);
    }

    const limited = await dispatch(
      new Request(`https://push.example/send/${TOKEN}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "message 31",
      }),
      env,
    );

    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(await limited.json()).toEqual({
      ok: false,
      error: "Rate limit exceeded: maximum 30 requests per minute per token",
      retry_after: 60,
      limit: 30,
      period: 60,
    });
    expect(calls).toHaveLength(30);
  });

  it("keeps rate limit counters isolated by token", async () => {
    const { env, kv, rateLimiter } = await seededContext();
    const secondToken = "fedcba9876543210fedcba9876543210";
    await seedToken(kv, secondToken, "99");
    rateLimiter.counts.set(TOKEN, 30);
    const calls = mockTelegram();

    const response = await dispatch(
      new Request(`https://push.example/send/${secondToken}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "separate counter",
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(calls[0]?.payload.chat_id).toBe("99");
    expect(rateLimiter.counts.get(TOKEN)).toBe(30);
    expect(rateLimiter.counts.get(secondToken)).toBe(1);
  });

  it("splits long messages into at most three 4000-character chunks", async () => {
    const { env } = await seededContext();
    const calls = mockTelegram();
    const longText = "a".repeat(CHUNK_LIMIT * 2 + 7);

    const response = await dispatch(
      new Request(`https://push.example/send/${TOKEN}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: longText,
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      chunks: 3,
      truncated: false,
    });
    expect(calls.map((call) => String(call.payload.text).length)).toEqual([
      CHUNK_LIMIT,
      CHUNK_LIMIT,
      7,
    ]);
    expect(calls.map((call) => call.payload.text).join("")).toBe(longText);
  });

  it("truncates content beyond three chunks and appends an explicit notice", async () => {
    const { env } = await seededContext();
    const calls = mockTelegram();

    const response = await dispatch(
      new Request(`https://push.example/send/${TOKEN}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "x".repeat(13000),
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      chunks: 3,
      truncated: true,
    });
    expect(calls).toHaveLength(3);
    const thirdChunk = String(calls[2]?.payload.text);
    expect(thirdChunk.endsWith(TRUNCATION_NOTICE)).toBe(true);
    expect(calls.map((call) => [...String(call.payload.text)].length)).toEqual([
      CHUNK_LIMIT,
      CHUNK_LIMIT,
      CHUNK_LIMIT,
    ]);
  });

  it("retries once as plain text when Telegram rejects parse_mode with HTTP 400", async () => {
    const { env } = await seededContext();
    const calls = mockTelegram((payload) => {
      if (payload.parse_mode !== undefined) {
        return telegramErrorResponse(400, "Bad Request: can't parse entities");
      }
      return telegramOkResponse();
    });

    const response = await dispatch(
      new Request(`https://push.example/send/${TOKEN}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Alert * raw",
          text: "body _ text",
          parse_mode: "MarkdownV2",
          disable_notification: true,
        }),
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      chunks: 1,
      format_fallbacks: 1,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.payload).toMatchObject({
      text: "*Alert \\* raw*\n\nbody _ text",
      parse_mode: "MarkdownV2",
      disable_notification: true,
    });
    expect(calls[1]?.payload).toEqual({
      chat_id: "424242",
      text: "Alert * raw\n\nbody _ text",
      disable_notification: true,
    });
    expect(calls[1]?.payload.parse_mode).toBeUndefined();
  });
});

describe("health endpoint", () => {
  it("returns HTTP 200", async () => {
    const { env } = createTestContext();
    const response = await dispatch(
      new Request("https://push.example/health"),
      env,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, service: "tgpush" });
  });
});
