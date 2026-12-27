import { vi } from "vitest";

import worker from "../src/index";
import { DEFAULT_REQUEST_RATE_LIMIT } from "../src/rate-limit";
import type { Env } from "../src/types";

export const TEST_WEBHOOK_SECRET = "TEST_WEBHOOK_SECRET";

export class MemoryKV {
  readonly values = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async put(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }

  clear(): void {
    this.values.clear();
  }
}

export interface TestContext {
  env: Env;
  kv: MemoryKV;
  rateLimiter: MemoryRateLimiter;
  requestRateLimiter: MemoryRateLimiter;
}

export class MemoryRateLimiter {
  readonly calls: RateLimitOptions[] = [];
  readonly counts = new Map<string, number>();
  limitValue = 30;

  async limit(options: RateLimitOptions): Promise<RateLimitOutcome> {
    this.calls.push(options);
    const delta = options.delta ?? 1;
    const current = this.counts.get(options.key) ?? 0;
    if (current < this.limitValue) {
      this.counts.set(options.key, current + delta);
      return { success: true };
    }
    return { success: false };
  }
}

export function createTestContext(options: {
  botToken?: string;
  inviteCode?: string;
  webhookSecret?: string | null;
  botUsername?: string;
} = {}): TestContext {
  const kv = new MemoryKV();
  const rateLimiter = new MemoryRateLimiter();
  const requestRateLimiter = new MemoryRateLimiter();
  requestRateLimiter.limitValue = DEFAULT_REQUEST_RATE_LIMIT;
  const env: Env = {
    TG_KV: kv as unknown as KVNamespace,
    RATE_LIMITER: rateLimiter as unknown as RateLimit,
    REQUEST_RATE_LIMITER: requestRateLimiter as unknown as RateLimit,
    TG_BOT_TOKEN: options.botToken ?? "TEST_BOT_TOKEN",
  };
  if (options.inviteCode !== undefined) {
    env.INVITE_CODE = options.inviteCode;
  }
  if (options.webhookSecret !== null) {
    env.TG_WEBHOOK_SECRET = options.webhookSecret ?? TEST_WEBHOOK_SECRET;
  }
  if (options.botUsername !== undefined) {
    env.TG_BOT_USERNAME = options.botUsername;
  }
  return { env, kv, rateLimiter, requestRateLimiter };
}

export async function dispatch(request: Request, env: Env): Promise<Response> {
  return worker.fetch(request, env);
}

export interface TelegramRequest {
  url: string;
  payload: Record<string, unknown>;
}

export function telegramOkResponse(messageId = 1): Response {
  return new Response(
    JSON.stringify({ ok: true, result: { message_id: messageId } }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

export function telegramErrorResponse(
  status = 400,
  description = "Bad Request: can't parse entities",
): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      error_code: status,
      description,
    }),
    { status, headers: { "content-type": "application/json" } },
  );
}

export function mockTelegram(
  responder: (
    payload: Record<string, unknown>,
    callIndex: number,
  ) => Response | Promise<Response> = () => telegramOkResponse(),
): TelegramRequest[] {
  const calls: TelegramRequest[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      calls.push({ url, payload });
      return responder(payload, calls.length - 1);
    }),
  );

  return calls;
}

export function webhookRequest(
  update: Record<string, unknown>,
  secret: string | null = TEST_WEBHOOK_SECRET,
): Request {
  const headers = new Headers({ "content-type": "application/json" });
  if (secret !== null) {
    headers.set("x-telegram-bot-api-secret-token", secret);
  }
  return new Request("https://push.example/webhook", {
    method: "POST",
    headers,
    body: JSON.stringify(update),
  });
}

export function commandUpdate(
  chatId: number,
  text: string,
  chatType = "private",
  fromId?: number,
): Record<string, unknown> {
  return {
    update_id: 1,
    message: {
      message_id: 1,
      from: { id: fromId ?? chatId },
      chat: { id: chatId, type: chatType },
      text,
    },
  };
}

export async function seedToken(
  kv: MemoryKV,
  token: string,
  chatId: string,
): Promise<void> {
  kv.values.set(`token:${token}`, chatId);
  kv.values.set(`chat:${chatId}`, token);
}
