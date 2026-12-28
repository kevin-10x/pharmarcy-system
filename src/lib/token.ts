// Web Crypto HMAC supports both Edge middleware and Node server actions.
export const SESSION_MAX_AGE = 60 * 60 * 12;

export function isConfigured() {
  return Boolean(
    process.env.AUTH_SECRET && process.env.AUTH_SECRET.length >= 32 &&
    process.env.ADMIN_PASSWORD && process.env.DATABASE_URL && process.env.DIRECT_URL
  );
}

async function key() {
  if (!isConfigured()) throw new Error("Application configuration unavailable");
  return crypto.subtle.importKey(
    "raw", new TextEncoder().encode(process.env.AUTH_SECRET!),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]
  );
}

export async function createSession() {
  const expires = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE;
  const payload = `v1.${expires}.${crypto.randomUUID()}`;
  const signature = await crypto.subtle.sign("HMAC", await key(), new TextEncoder().encode(payload));
  return payload + "." + Array.from(new Uint8Array(signature)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function verifySession(session: string | undefined) {
  if (!session || !isConfigured()) return false;
  const match = /^v1\.([0-9]{1,12})\.([0-9a-f-]{36})\.([0-9a-f]{64})$/.exec(session);
  if (!match) return false;
  const expires = Number(match[1]);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(expires) || expires <= now || expires > now + SESSION_MAX_AGE) return false;
  try {
    const signature = Uint8Array.from(match[3].match(/../g)!, (b) => parseInt(b, 16));
    return await crypto.subtle.verify("HMAC", await key(), signature, new TextEncoder().encode(`v1.${match[1]}.${match[2]}`));
  } catch {
    return false;
  }
}
