import { jsonResponse } from "../http";
import { getChatForToken } from "../kv";
import { prepareMessages } from "../messages";
import {
  consumeTokenRateLimit,
  DEFAULT_RATE_LIMIT,
  DEFAULT_RATE_LIMIT_PERIOD_SECONDS,
} from "../rate-limit";
import { sendTelegramMessage } from "../telegram";
import type { Env, MessageInput, ParseMode } from "../types";

const PARSE_MODES: readonly ParseMode[] = ["MarkdownV2", "Markdown", "HTML"];

function invalidInput(error: string): Response {
  return jsonResponse({ ok: false, error }, 400);
}

function parseParseMode(value: unknown): ParseMode | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string" && PARSE_MODES.includes(value as ParseMode)) {
    return value as ParseMode;
  }
  return null;
}

function parseJsonMessage(value: unknown): MessageInput | string {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return "JSON body must be an object";
  }

  const record = value as Record<string, unknown>;
  if (typeof record.text !== "string") {
    return "JSON field 'text' must be a string";
  }

  let title: string | undefined;
  if (record.title !== undefined) {
    if (typeof record.title !== "string") {
      return "JSON field 'title' must be a string";
    }
    title = record.title;
  }

  const parseMode = parseParseMode(record.parse_mode);
  if (parseMode === null) {
    return "JSON field 'parse_mode' must be MarkdownV2, Markdown, or HTML";
  }

  let disableNotification: boolean | undefined;
  if (record.disable_notification !== undefined) {
    if (typeof record.disable_notification !== "boolean") {
      return "JSON field 'disable_notification' must be a boolean";
    }
    disableNotification = record.disable_notification;
  }

  const input: MessageInput = { text: record.text };
  if (title !== undefined) {
    input.title = title;
  }
  if (parseMode !== undefined) {
    input.parse_mode = parseMode;
  }
  if (disableNotification !== undefined) {
    input.disable_notification = disableNotification;
  }
  return input;
}

function parseGetMessage(url: URL): MessageInput | string {
  const text = url.searchParams.get("text");
  if (text === null) {
    return "Query parameter 'text' is required";
  }

  const title = url.searchParams.get("title");
  const parseMode = parseParseMode(url.searchParams.get("parse_mode") ?? undefined);
  if (parseMode === null) {
    return "Query parameter 'parse_mode' must be MarkdownV2, Markdown, or HTML";
  }

  let disableNotification: boolean | undefined;
  const notificationValue = url.searchParams.get("disable_notification");
  if (notificationValue !== null) {
    if (notificationValue !== "true" && notificationValue !== "false") {
      return "Query parameter 'disable_notification' must be true or false";
    }
    disableNotification = notificationValue === "true";
  }

  const input: MessageInput = { text };
  if (title !== null) {
    input.title = title;
  }
  if (parseMode !== undefined) {
    input.parse_mode = parseMode;
  }
  if (disableNotification !== undefined) {
    input.disable_notification = disableNotification;
  }
  return input;
}

async function parsePostMessage(request: Request): Promise<MessageInput | string> {
  const contentType = request.headers.get("content-type");
  const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";

  if (mediaType === "" || mediaType === "text/plain") {
    return { text: await request.text() };
  }

  if (mediaType !== "application/json") {
    return `Unsupported Content-Type '${mediaType}'; use text/plain or application/json`;
  }

  let value: unknown;
  try {
    value = await request.json();
  } catch {
    return "Request body is not valid JSON";
  }
  return parseJsonMessage(value);
}

function getBearerToken(request: Request): string | null {
  const authorization = request.headers.get("authorization");
  if (!authorization) {
    return null;
  }

  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return match?.[1]?.trim() || null;
}

function unauthorized(error = "Invalid or missing token"): Response {
  return jsonResponse(
    { ok: false, error },
    401,
    { "www-authenticate": "Bearer" },
  );
}

export async function handleSend(
  request: Request,
  env: Env,
  pathToken?: string,
): Promise<Response> {
  if (request.method !== "POST" && request.method !== "GET") {
    return jsonResponse(
      { ok: false, error: "Method not allowed" },
      405,
      { allow: "GET, POST" },
    );
  }

  const token = pathToken || getBearerToken(request);
  if (!token) {
    return unauthorized("Missing push token");
  }

  const chatId = await getChatForToken(env.TG_KV, token);
  if (!chatId) {
    return unauthorized();
  }

  const rateLimit = await consumeTokenRateLimit(env.RATE_LIMITER, token);
  if (!rateLimit.allowed) {
    return jsonResponse(
      {
        ok: false,
        error: `Rate limit exceeded: maximum ${DEFAULT_RATE_LIMIT} requests per minute per token`,
        retry_after: DEFAULT_RATE_LIMIT_PERIOD_SECONDS,
        limit: DEFAULT_RATE_LIMIT,
        period: DEFAULT_RATE_LIMIT_PERIOD_SECONDS,
      },
      429,
      {
        "retry-after": String(DEFAULT_RATE_LIMIT_PERIOD_SECONDS),
      },
    );
  }

  let input: MessageInput | string;
  if (request.method === "GET") {
    input = parseGetMessage(new URL(request.url));
  } else {
    input = await parsePostMessage(request);
  }

  if (typeof input === "string") {
    const isUnsupportedType = input.startsWith("Unsupported Content-Type");
    const response = invalidInput(input);
    if (isUnsupportedType) {
      return new Response(response.body, {
        status: 415,
        headers: response.headers,
      });
    }
    return response;
  }

  if (input.text.trim().length === 0) {
    return invalidInput("Message text must not be empty");
  }

  if (!env.TG_BOT_TOKEN) {
    return jsonResponse({ ok: false, error: "TG_BOT_TOKEN is not configured" }, 500);
  }

  const plan = prepareMessages(input);
  let formatFallbacks = 0;

  for (let index = 0; index < plan.messages.length; index += 1) {
    const message = plan.messages[index] as (typeof plan.messages)[number];
    const options = {
      ...(message.parseMode === undefined
        ? {}
        : { parse_mode: message.parseMode }),
      ...(input.disable_notification === undefined
        ? {}
        : { disable_notification: input.disable_notification }),
    };

    let result = await sendTelegramMessage(
      env.TG_BOT_TOKEN,
      chatId,
      message.formatted,
      options,
    );

    if (!result.ok && result.status === 400 && message.parseMode !== undefined) {
      formatFallbacks += 1;
      const fallbackOptions =
        input.disable_notification === undefined
          ? {}
          : { disable_notification: input.disable_notification };
      result = await sendTelegramMessage(
        env.TG_BOT_TOKEN,
        chatId,
        message.plain,
        fallbackOptions,
      );
    }

    if (!result.ok) {
      return jsonResponse(
        {
          ok: false,
          error: `Telegram API rejected the message: ${result.description}`,
          chunk: index + 1,
          chunks_sent: index,
        },
        502,
      );
    }
  }

  return jsonResponse({
    ok: true,
    chunks: plan.messages.length,
    truncated: plan.truncated,
    format_fallbacks: formatFallbacks,
  });
}
