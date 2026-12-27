import { readRequestBody } from "../body";
import { jsonResponse } from "../http";
import { bindChat, getChatForToken, getTokenForChat } from "../kv";
import { consumeWebhookRateLimit } from "../rate-limit";
import { sendTelegramMessage } from "../telegram";
import type { Env } from "../types";

const COMMAND_PATTERN =
  /^\/(start|reset|token|help)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/;
const SUPPORTED_CHAT_TYPES = new Set(["private", "group", "supergroup"]);

interface IncomingMessage {
  text?: unknown;
  chat?: {
    id?: unknown;
    type?: unknown;
  };
  from?: {
    id?: unknown;
  };
}

interface IncomingUpdate {
  message?: IncomingMessage;
}

type CommandName = "start" | "reset" | "token" | "help";

interface ParsedCommand {
  name: CommandName;
  argument: string;
  botUsername?: string;
}

function parseCommand(text: string): ParsedCommand | null {
  const match = COMMAND_PATTERN.exec(text.trim());
  if (!match) {
    return null;
  }

  const name = match[1] as CommandName;
  const argument = match[3]?.trim() ?? "";
  if (match[2] !== undefined) {
    return { name, argument, botUsername: match[2] };
  }
  return { name, argument };
}

function isIncomingUpdate(value: unknown): value is IncomingUpdate {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pushUrl(origin: string, token?: string): string {
  return token
    ? `${origin}/send/${token}`
    : `${origin}/send/<TOKEN>`;
}

function helpText(url: string): string {
  return [
    "TG Push 使用示例：",
    "",
    "纯文本：",
    `curl -X POST "${url}" -H 'Content-Type: text/plain' --data-binary '部署完成'`,
    "",
    "JSON：",
    `curl -X POST "${url}" -H 'Content-Type: application/json' -d '{"title":"任务告警","text":"任务执行失败"}'`,
    "",
    "管道输入：",
    `tail -n 100 app.log | curl -X POST "${url}" -H 'Content-Type: text/plain' --data-binary @-`,
    "",
    `查看当前推送地址：/token；轮换 Token：/reset。`,
  ].join("\n");
}

function tokenText(kind: "bound" | "created" | "reset", url: string, token: string): string {
  const heading =
    kind === "created"
      ? "绑定成功"
      : kind === "reset"
        ? "Token 已重置"
        : "当前推送绑定";

  return [
    heading,
    "",
    `Token: ${token}`,
    `推送 URL: ${url}`,
    "",
    "可发送 /help 查看 curl 示例。",
  ].join("\n");
}

async function reply(env: Env, chatId: number, text: string): Promise<void> {
  const result = await sendTelegramMessage(env.TG_BOT_TOKEN, chatId, text);
  if (!result.ok) {
    console.error(`Failed to send Telegram command reply: ${result.description}`);
  }
}

export async function handleWebhook(request: Request, env: Env): Promise<Response> {
  const webhookSecret = env.TG_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.error("TG_WEBHOOK_SECRET is not configured");
    return jsonResponse(
      { ok: false, error: "TG_WEBHOOK_SECRET is not configured" },
      500,
    );
  }
  if (
    request.headers.get("x-telegram-bot-api-secret-token") !== webhookSecret
  ) {
    return jsonResponse({ ok: false, error: "Unauthorized webhook request" }, 401);
  }

  const body = await readRequestBody(request);
  if (!body.ok) {
    return jsonResponse({ ok: false, error: "Request body is too large" }, 413);
  }

  let update: unknown;
  try {
    update = JSON.parse(body.text);
  } catch {
    return jsonResponse({ ok: false, error: "Request body is not valid JSON" }, 400);
  }

  if (!isIncomingUpdate(update)) {
    return jsonResponse({ ok: false, error: "Webhook body must be a JSON object" }, 400);
  }

  const message = update.message;
  if (!message || typeof message.text !== "string") {
    return jsonResponse({ ok: true, ignored: true });
  }

  const chatId = message.chat?.id;
  const chatType = message.chat?.type;
  if (
    typeof chatId !== "number" ||
    !Number.isSafeInteger(chatId) ||
    typeof chatType !== "string" ||
    !SUPPORTED_CHAT_TYPES.has(chatType)
  ) {
    return jsonResponse({ ok: true, ignored: true });
  }

  const command = parseCommand(message.text);
  if (!command) {
    return jsonResponse({ ok: true, ignored: true });
  }

  const configuredBotUsername = env.TG_BOT_USERNAME?.replace(/^@/, "").toLowerCase();
  if (
    command.botUsername !== undefined &&
    command.botUsername.toLowerCase() !== configuredBotUsername
  ) {
    return jsonResponse({ ok: true, ignored: true });
  }

  const fromId = message.from?.id;
  const rateLimitUserId =
    typeof fromId === "number" && Number.isSafeInteger(fromId)
      ? fromId
      : undefined;
  const rateLimit = await consumeWebhookRateLimit(
    env.RATE_LIMITER,
    chatId,
    rateLimitUserId,
  );
  if (!rateLimit.allowed) {
    return jsonResponse({ ok: true, throttled: true });
  }

  const origin = new URL(request.url).origin;

  if (command.name === "help") {
    await reply(env, chatId, helpText(pushUrl(origin)));
    return jsonResponse({ ok: true, handled: "help" });
  }

  if (command.name === "token") {
    const token = await getTokenForChat(env.TG_KV, chatId);
    if (token) {
      const validToken = await getChatForToken(env.TG_KV, token);
      if (validToken === String(chatId)) {
        await reply(env, chatId, tokenText("bound", pushUrl(origin, token), token));
      } else {
        // Repair a dangling reverse mapping if KV writes were interrupted.
        const replacement = await bindChat(env.TG_KV, chatId, token);
        await reply(
          env,
          chatId,
          tokenText("reset", pushUrl(origin, replacement), replacement),
        );
      }
    } else {
      await reply(env, chatId, "当前尚未绑定。发送 /start 开始绑定。");
    }
    return jsonResponse({ ok: true, handled: "token" });
  }

  if (command.name === "start") {
    const existingToken = await getTokenForChat(env.TG_KV, chatId);
    if (existingToken) {
      const validToken = await getChatForToken(env.TG_KV, existingToken);
      if (validToken === String(chatId)) {
        await reply(env, chatId, tokenText("bound", pushUrl(origin, existingToken), existingToken));
        return jsonResponse({ ok: true, handled: "start", created: false });
      }
      const replacement = await bindChat(env.TG_KV, chatId, existingToken);
      await reply(env, chatId, tokenText("reset", pushUrl(origin, replacement), replacement));
      return jsonResponse({
        ok: true,
        handled: "start",
        created: false,
        repaired: true,
      });
    }

    const inviteCode = env.INVITE_CODE;
    if (inviteCode && command.argument !== inviteCode) {
      await reply(
        env,
        chatId,
        "需要有效邀请码。请发送 /start <邀请码>。",
      );
      return jsonResponse({ ok: true, handled: "start", created: false, authorized: false });
    }

    const token = await bindChat(env.TG_KV, chatId);
    await reply(env, chatId, tokenText("created", pushUrl(origin, token), token));
    return jsonResponse({ ok: true, handled: "start", created: true });
  }

  const previousToken = await getTokenForChat(env.TG_KV, chatId);
  if (!previousToken) {
    await reply(
      env,
      chatId,
      env.INVITE_CODE
        ? "当前尚未绑定。请发送 /start <邀请码> 开始绑定。"
        : "当前尚未绑定。请发送 /start 开始绑定。",
    );
    return jsonResponse({ ok: true, handled: "reset", created: false });
  }

  const token = await bindChat(env.TG_KV, chatId, previousToken);
  await reply(env, chatId, tokenText("reset", pushUrl(origin, token), token));
  return jsonResponse({ ok: true, handled: "reset" });
}
