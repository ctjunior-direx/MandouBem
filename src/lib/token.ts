const OWNER_TOKEN_KEY = 'mandou-bem-owner-token-v1';

let memoryToken: string | null = null;

function generateHighEntropyToken(): string {
  const bytes = new Uint8Array(32); // 256 bits
  crypto.getRandomValues(bytes);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Retorna ou cria o token anônimo de alta entropia (256 bits) do navegador.
 * O backend armazena apenas o hash SHA-256 deste token.
 */
export function getOrCreateOwnerToken(): string {
  if (memoryToken) {
    return memoryToken;
  }

  try {
    const existing = localStorage.getItem(OWNER_TOKEN_KEY);
    if (existing && existing.length >= 24) {
      memoryToken = existing;
      return existing;
    }
  } catch {
    // Storage bloqueado: segue com token de sessão em memória
  }

  const created = generateHighEntropyToken();
  memoryToken = created;

  try {
    localStorage.setItem(OWNER_TOKEN_KEY, created);
  } catch {
    // Storage bloqueado
  }

  return created;
}
