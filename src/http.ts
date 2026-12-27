export function jsonResponse(
  body: Record<string, unknown>,
  status = 200,
  headers?: HeadersInit,
): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("content-type", "application/json; charset=utf-8");

  return new Response(JSON.stringify(body), { status, headers: responseHeaders });
}

export function methodNotAllowed(allowed: string[]): Response {
  return jsonResponse(
    { ok: false, error: "Method not allowed" },
    405,
    { allow: allowed.join(", ") },
  );
}

export function notFound(): Response {
  return jsonResponse({ ok: false, error: "Not found" }, 404);
}
