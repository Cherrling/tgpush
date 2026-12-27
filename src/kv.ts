const TOKEN_PREFIX = "token:";
const CHAT_PREFIX = "chat:";

export function tokenKey(token: string): string {
  return `${TOKEN_PREFIX}${token}`;
}

export function chatKey(chatId: number | string): string {
  return `${CHAT_PREFIX}${chatId}`;
}

export async function getTokenForChat(
  kv: KVNamespace,
  chatId: number,
): Promise<string | null> {
  return kv.get(chatKey(chatId));
}

export async function getChatForToken(
  kv: KVNamespace,
  token: string,
): Promise<string | null> {
  return kv.get(tokenKey(token));
}

export function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function createUniqueToken(kv: KVNamespace): Promise<string> {
  // A collision is practically impossible for a 128-bit token. The loop also
  // makes the binding safe if a mocked or constrained RNG ever repeats a value.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const token = generateToken();
    if ((await kv.get(tokenKey(token))) === null) {
      return token;
    }
  }

  throw new Error("Unable to generate a unique token");
}

async function deleteKeyWithRetry(
  kv: KVNamespace,
  key: string,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await kv.delete(key);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

export async function bindChat(
  kv: KVNamespace,
  chatId: number,
  previousToken?: string,
): Promise<string> {
  const token = await createUniqueToken(kv);

  // Revoke the previous token first so a failed later write cannot leave both
  // the old and replacement tokens valid. If a write fails after this point,
  // the chat mapping is dangling and /token or /start repairs it.
  if (previousToken && previousToken !== token) {
    await deleteKeyWithRetry(kv, tokenKey(previousToken));
  }

  try {
    await kv.put(tokenKey(token), String(chatId));
    await kv.put(chatKey(chatId), token);
  } catch (error) {
    try {
      await deleteKeyWithRetry(kv, tokenKey(token));
    } catch {
      // Preserve the original write error.
    }
    throw error;
  }

  return token;
}
