const MIN_TOKEN_LENGTH = 24;
const MAX_TOKEN_LENGTH = 128;
const TOKEN_CHAR_REGEX = /^[A-Za-z0-9_-]+$/;

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

export function isValidOwnerTokenFormat(token: string | null): token is string {
  if (!token) return false;
  if (token.length < MIN_TOKEN_LENGTH || token.length > MAX_TOKEN_LENGTH) {
    return false;
  }
  return TOKEN_CHAR_REGEX.test(token);
}

/**
 * Gera hash SHA-256 irreversível do token de autoria usando pepper server-side.
 * O token bruto NUNCA é armazenado no banco de dados nem retornado em respostas.
 */
export async function hashOwnerToken(token: string, pepper: string): Promise<string> {
  const data = new TextEncoder().encode(`mandou-bem:owner:v1:${pepper}:${token}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return toHex(digest);
}

/**
 * Gera hash SHA-256 do IP do cliente para chave de rate limit sem armazenar IP bruto.
 */
export async function hashClientIdentifier(ip: string, pepper: string): Promise<string> {
  const data = new TextEncoder().encode(`mandou-bem:ip:v1:${pepper}:${ip}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return toHex(digest).slice(0, 32);
}

/**
 * Comparação em tempo constante para hashes e segredos administrativos.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  const maxLen = Math.max(bufA.length, bufB.length);
  let diff = bufA.length ^ bufB.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (bufA[i] ?? 0) ^ (bufB[i] ?? 0);
  }
  return diff === 0;
}

export function generateId(): string {
  return crypto.randomUUID();
}
