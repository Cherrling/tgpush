import { afterEach, describe, expect, it, vi } from "vitest";

import { MAX_REQUEST_BODY_BYTES } from "../src/body";
import {
  commandUpdate,
  createTestContext,
  dispatch,
  mockTelegram,
  webhookRequest,
} from "./helpers";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("POST /webhook", () => {
  it("binds a chat only with the configured invite code and stores both mappings", async () => {
    const { env, kv } = createTestContext({ inviteCode: "OPEN-SESAME" });
    const calls = mockTelegram();

    const response = await dispatch(
      webhookRequest(commandUpdate(12345, "/start OPEN-SESAME")),
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      handled: "start",
      created: true,
    });

    const token = kv.values.get("chat:12345");
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(kv.values.get(`token:${token}`)).toBe("12345");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      "https://api.telegram.org/botTEST_BOT_TOKEN/sendMessage",
    );
    expect(calls[0]?.payload).toMatchObject({ chat_id: 12345 });
    expect(calls[0]?.payload.text).toContain(
      `https://push.example/send/${token}`,
    );
  });

  it("does not bind when the invite code is missing or wrong", async () => {
    const { env, kv } = createTestContext({ inviteCode: "OPEN-SESAME" });
    const calls = mockTelegram();

    const response = await dispatch(
      webhookRequest(commandUpdate(12345, "/start wrong")),
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      authorized: false,
    });
    expect(kv.values.size).toBe(0);
    expect(calls[0]?.payload.text).toContain("需要有效邀请码");
  });

  it("never creates a binding through /reset on an unbound chat", async () => {
    const { env, kv } = createTestContext({ inviteCode: "OPEN-SESAME" });
    const calls = mockTelegram();

    const response = await dispatch(
      webhookRequest(commandUpdate(12345, "/reset OPEN-SESAME")),
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      handled: "reset",
      created: false,
    });
    expect(kv.values.size).toBe(0);
    expect(calls[0]?.payload.text).toContain("尚未绑定");
  });

  it("returns the existing token from /start without rotating it", async () => {
    const { env, kv } = createTestContext();
    const calls = mockTelegram();
    await kv.put("chat:12345", "existing-token");
    await kv.put("token:existing-token", "12345");

    const response = await dispatch(
      webhookRequest(commandUpdate(12345, "/start")),
      env,
    );

    expect(await response.json()).toMatchObject({
      handled: "start",
      created: false,
    });
    expect(kv.values.get("chat:12345")).toBe("existing-token");
    expect(calls[0]?.payload.text).toContain("existing-token");
  });

  it("repairs a dangling reverse mapping on /start", async () => {
    const { env, kv } = createTestContext();
    const calls = mockTelegram();
    await kv.put("chat:12345", "dangling-token");

    const response = await dispatch(
      webhookRequest(commandUpdate(12345, "/start")),
      env,
    );

    expect(await response.json()).toMatchObject({
      ok: true,
      handled: "start",
      created: false,
      repaired: true,
    });
    const replacement = kv.values.get("chat:12345");
    expect(replacement).toMatch(/^[0-9a-f]{32}$/);
    expect(kv.values.get("token:dangling-token")).toBeUndefined();
    expect(kv.values.get(`token:${replacement}`)).toBe("12345");
    expect(calls[0]?.payload.text).toContain(String(replacement));
  });

  it("rotates and invalidates the old token on /reset", async () => {
    const { env, kv } = createTestContext();
    const calls = mockTelegram();
    await kv.put("chat:-10099", "old-token");
    await kv.put("token:old-token", "-10099");

    const response = await dispatch(
      webhookRequest(commandUpdate(-10099, "/reset", "supergroup")),
      env,
    );

    expect(response.status).toBe(200);
    const newToken = kv.values.get("chat:-10099");
    expect(newToken).toMatch(/^[0-9a-f]{32}$/);
    expect(newToken).not.toBe("old-token");
    expect(kv.values.get("token:old-token")).toBeUndefined();
    expect(kv.values.get(`token:${newToken}`)).toBe("-10099");
    expect(calls[0]?.payload.text).toContain("Token 已重置");
  });

  it("shows the bound URL for /token and curl examples for /help", async () => {
    const { env, kv } = createTestContext();
    const calls = mockTelegram();
    kv.values.set("chat:7", "abc123");
    kv.values.set("token:abc123", "7");

    await dispatch(webhookRequest(commandUpdate(7, "/token")), env);
    await dispatch(webhookRequest(commandUpdate(7, "/help")), env);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.payload.text).toContain("https://push.example/send/abc123");
    expect(calls[1]?.payload.text).toContain("application/json");
    expect(calls[1]?.payload.text).toContain("--data-binary @-");
    expect(calls[1]?.payload.text).toContain("https://push.example/send/<TOKEN>");
    expect(calls[1]?.payload.text).not.toContain("abc123");
  });

  it("fails closed when TG_WEBHOOK_SECRET is not configured", async () => {
    const { env, kv } = createTestContext({ webhookSecret: null });
    const calls = mockTelegram();

    const response = await dispatch(
      webhookRequest(commandUpdate(1, "/start OPEN-SESAME")),
      env,
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: "TG_WEBHOOK_SECRET is not configured",
    });
    expect(kv.values.size).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("validates the webhook secret and quickly ignores unrelated messages", async () => {
    const { env } = createTestContext({ webhookSecret: "webhook-secret" });
    const calls = mockTelegram();

    const rejected = await dispatch(
      webhookRequest(commandUpdate(1, "/help"), "wrong"),
      env,
    );
    expect(rejected.status).toBe(401);

    const missingSecret = await dispatch(
      webhookRequest(commandUpdate(1, "/help"), null),
      env,
    );
    expect(missingSecret.status).toBe(401);

    const ignored = await dispatch(
      webhookRequest(commandUpdate(1, "just chatting"), "webhook-secret"),
      env,
    );
    expect(ignored.status).toBe(200);
    expect(await ignored.json()).toMatchObject({ ok: true, ignored: true });
    expect(calls).toHaveLength(0);
  });

  it("throttles webhook commands per user without blocking other users", async () => {
    const { env } = createTestContext();
    const calls = mockTelegram();

    for (let index = 0; index < 30; index += 1) {
      const response = await dispatch(
        webhookRequest(commandUpdate(10, "/help", "private", 10)),
        env,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true,
        handled: "help",
      });
    }

    const throttled = await dispatch(
      webhookRequest(commandUpdate(10, "/help", "private", 10)),
      env,
    );
    expect(throttled.status).toBe(200);
    expect(await throttled.json()).toEqual({ ok: true, throttled: true });
    expect(calls).toHaveLength(30);

    const otherUser = await dispatch(
      webhookRequest(commandUpdate(-10099, "/help", "supergroup", 20)),
      env,
    );
    expect(otherUser.status).toBe(200);
    expect(await otherUser.json()).toMatchObject({
      ok: true,
      handled: "help",
    });
    expect(calls).toHaveLength(31);
  });

  it("ignores commands addressed to another bot or without a configured bot username", async () => {
    const configured = createTestContext({ botUsername: "my_push_bot" });
    const calls = mockTelegram();

    const wrongBot = await dispatch(
      webhookRequest(commandUpdate(1, "/help@other_bot")),
      configured.env,
    );
    expect(await wrongBot.json()).toMatchObject({ ok: true, ignored: true });
    expect(calls).toHaveLength(0);

    const rightBot = await dispatch(
      webhookRequest(commandUpdate(1, "/help@my_push_bot")),
      configured.env,
    );
    expect(await rightBot.json()).toMatchObject({ ok: true, handled: "help" });
    expect(calls).toHaveLength(1);

    const unconfigured = createTestContext();
    const noUsername = await dispatch(
      webhookRequest(commandUpdate(1, "/help@my_push_bot")),
      unconfigured.env,
    );
    expect(await noUsername.json()).toMatchObject({ ok: true, ignored: true });
    expect(calls).toHaveLength(1);
  });

  it("rejects oversized webhook request bodies with 413", async () => {
    const { env } = createTestContext();
    const calls = mockTelegram();
    const oversized = {
      ...commandUpdate(1, "/help"),
      padding: "x".repeat(MAX_REQUEST_BODY_BYTES),
    };

    const response = await dispatch(webhookRequest(oversized), env);

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      ok: false,
      error: "Request body is too large",
    });
    expect(calls).toHaveLength(0);
  });
});
