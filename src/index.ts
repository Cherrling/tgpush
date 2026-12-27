import { handleSend } from "./handlers/send";
import { handleWebhook } from "./handlers/webhook";
import { jsonResponse, methodNotAllowed, notFound } from "./http";
import type { Env } from "./types";

function decodePathToken(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      if (request.method !== "GET") {
        return methodNotAllowed(["GET"]);
      }
      return jsonResponse({ ok: true, service: "tgpush" });
    }

    if (url.pathname === "/webhook") {
      if (request.method !== "POST") {
        return methodNotAllowed(["POST"]);
      }
      return handleWebhook(request, env);
    }

    if (url.pathname === "/send") {
      return handleSend(request, env);
    }

    const sendMatch = /^\/send\/([^/]+)$/.exec(url.pathname);
    if (sendMatch?.[1]) {
      const token = decodePathToken(sendMatch[1]);
      if (!token) {
        return jsonResponse({ ok: false, error: "Invalid token encoding" }, 400);
      }
      return handleSend(request, env, token);
    }

    return notFound();
  },
} satisfies ExportedHandler<Env>;
