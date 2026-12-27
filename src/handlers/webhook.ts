import { jsonResponse } from "../http";
import { bindChat, getChatForToken, getTokenForChat } from "../kv";
import { sendTelegramMessage } from "../telegram";
import type { Env } from "../types";

const COMMAND_PATTERN = /^\/(start|reset|token|help)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/;
const SUPPORTED_CHAT_TYPES = new Set(["private", "group", "supergroup"]);

interface IncomingMessage {
  text?: unknown;
  chat?: {
    id?: unknown;
    type?: unknown;
  };
}

interface IncomingUpdate {
  message?: IncomingMessage;
}

type CommandName = "start" | "reset" | "token" | "help";

interface ParsedCommand {
  name: CommandName;
  argument: string;
}

function parseCommand(text: string): ParsedCommand | null {
  const match = COMMAND_PATTERN.exec(text.trim());
  if (!match) {
    return null;
  }

  return {
    name: match[1] as CommandName,
    argument: match[2]?.trim() ?? "",
  };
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
    `查看当前推送地址：/token；轮换 Token：/reset（旧 Token 会立即失效）。`,
  ].join("\n");
}

function tokenText(kind: "bound" | "created" | "reset", url: string, token: string): string {
  const heading =
    kind === "created"
      ? "绑定成功"
      : kind === "reset"
        ? "Token 已重置，旧 Token 已作废"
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
  if (
    env.TG_WEBHOOK_SECRET &&
    request.headers.get("x-telegram-bot-api-secret-token") !== env.TG_WEBHOOK_SECRET
  ) {
    return jsonResponse({ ok: false, error: "Unauthorized webhook request" }, 401);
  }

  let update: unknown;
  try {
    update = await request.json();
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

  const origin = new URL(request.url).origin;

  if (command.name === "help") {
    const token = await getTokenForChat(env.TG_KV, chatId);
    await reply(env, chatId, helpText(pushUrl(origin, token ?? undefined)));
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
      await reply(env, chatId, tokenText("bound", pushUrl(origin, existingToken), existingToken));
      return jsonResponse({ ok: true, handled: "start", created: false });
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
  const token = await bindChat(env.TG_KV, chatId, previousToken ?? undefined);
  await reply(env, chatId, tokenText("reset", pushUrl(origin, token), token));
  return jsonResponse({ ok: true, handled: "reset" });
}
