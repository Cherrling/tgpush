export interface Env {
  TG_KV: KVNamespace;
  RATE_LIMITER: RateLimit;
  REQUEST_RATE_LIMITER: RateLimit;
  TG_BOT_TOKEN: string;
  TG_WEBHOOK_SECRET?: string;
  INVITE_CODE?: string;
  TG_BOT_USERNAME?: string;
}

export type ParseMode = "MarkdownV2" | "Markdown" | "HTML";

export interface MessageInput {
  text: string;
  title?: string;
  parse_mode?: ParseMode;
  disable_notification?: boolean;
}
