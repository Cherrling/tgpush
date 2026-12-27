export const DEFAULT_RATE_LIMIT = 30;
export const DEFAULT_RATE_LIMIT_PERIOD_SECONDS = 60;
export const DEFAULT_REQUEST_RATE_LIMIT = 120;
export const DEFAULT_REQUEST_RATE_LIMIT_PERIOD_SECONDS = 60;

export interface RateLimitDecision {
  allowed: boolean;
}

export async function consumeRateLimit(
  limiter: RateLimit,
  key: string,
): Promise<RateLimitDecision> {
  const outcome = await limiter.limit({ key });
  return { allowed: outcome.success };
}

export async function consumeTokenRateLimit(
  limiter: RateLimit,
  token: string,
): Promise<RateLimitDecision> {
  return consumeRateLimit(limiter, token);
}

export function sendRequestRateLimitKey(clientIp: string): string {
  return `send:ip:${clientIp}`;
}

export function webhookRateLimitKey(
  chatId: number,
  userId?: number,
): string {
  return userId === undefined
    ? `webhook:chat:${chatId}`
    : `webhook:user:${userId}`;
}

export async function consumeWebhookRateLimit(
  limiter: RateLimit,
  chatId: number,
  userId?: number,
): Promise<RateLimitDecision> {
  return consumeRateLimit(limiter, webhookRateLimitKey(chatId, userId));
}
