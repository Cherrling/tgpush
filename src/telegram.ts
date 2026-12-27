import type { ParseMode } from "./types";

const TELEGRAM_API_BASE = "https://api.telegram.org";

export interface TelegramSendOptions {
  parse_mode?: ParseMode;
  disable_notification?: boolean;
}

export type TelegramSendResult =
  | { ok: true; messageId?: number }
  | { ok: false; status: number; description: string };

interface TelegramApiResponse {
  ok?: unknown;
  error_code?: unknown;
  description?: unknown;
  result?: {
    message_id?: unknown;
  };
}

export async function sendTelegramMessage(
  botToken: string,
  chatId: string | number,
  text: string,
  options: TelegramSendOptions = {},
): Promise<TelegramSendResult> {
  if (!botToken) {
    return {
      ok: false,
      status: 500,
      description: "TG_BOT_TOKEN is not configured",
    };
  }

  const payload: Record<string, unknown> = {
    chat_id: chatId,
    text,
  };

  if (options.parse_mode !== undefined) {
    payload.parse_mode = options.parse_mode;
  }
  if (options.disable_notification !== undefined) {
    payload.disable_notification = options.disable_notification;
  }

  let response: Response;
  try {
    response = await fetch(`${TELEGRAM_API_BASE}/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    // Do not propagate an exception message because the request URL contains
    // the bot token.
    return {
      ok: false,
      status: 0,
      description: "Telegram API request failed",
    };
  }

  let data: TelegramApiResponse = {};
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      data = parsed as TelegramApiResponse;
    }
  } catch {
    // Fall back to the HTTP status and status text below.
  }

  if (response.ok && data.ok === true) {
    const messageId =
      typeof data.result?.message_id === "number"
        ? data.result.message_id
        : undefined;
    return messageId === undefined
      ? { ok: true }
      : { ok: true, messageId };
  }

  const status =
    typeof data.error_code === "number" ? data.error_code : response.status;
  const description =
    typeof data.description === "string" && data.description.length > 0
      ? data.description
      : response.statusText || "Telegram API rejected the message";

  return { ok: false, status, description };
}
