export const DEFAULT_RATE_LIMIT = 30;
export const DEFAULT_RATE_LIMIT_PERIOD_SECONDS = 60;

export interface RateLimitDecision {
  allowed: boolean;
}

export async function consumeTokenRateLimit(
  limiter: RateLimit,
  token: string,
): Promise<RateLimitDecision> {
  const outcome = await limiter.limit({ key: token });
  return { allowed: outcome.success };
}
