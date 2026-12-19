import type { D1Database } from '@cloudflare/workers-types';

export interface AssetsFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface WorkerEnv {
  DB?: D1Database;
  ASSETS?: AssetsFetcher;
  APP_ENV?: string;
  FILEBASE_ENDPOINT?: string;
  FILEBASE_REGION?: string;
  FILEBASE_BUCKET?: string;
  FILEBASE_ACCESS_KEY_ID?: string;
  FILEBASE_SECRET_ACCESS_KEY?: string;
  TOKEN_PEPPER?: string;
  ADMIN_SECRET?: string;
  ALLOWED_ORIGINS?: string;
}

export interface FilebaseConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface ResolvedServerConfig {
  appEnv: 'development' | 'production';
  storageConfigured: boolean;
  mediaConfigured: boolean;
  pepperConfigured: boolean;
  filebase: FilebaseConfig | null;
  tokenPepper: string | null;
  adminSecret: string | null;
  allowedOrigins: string[];
}

const BUCKET_REGEX = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const ALLOWED_S3_HOST_PATTERNS = [
  /^s3\.filebase\.(com|io)$/i,
  /^[a-z0-9-]+\.filebase\.(com|io)$/i,
];

function isPlaceholder(value: string | undefined): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  const upper = trimmed.toUpperCase();
  return (
    upper.startsWith('REPLACE_WITH_') ||
    upper.startsWith('REPLACE-') ||
    upper === 'YOUR_BUCKET' ||
    upper === 'CHANGEME'
  );
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === '[::1]' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }
  // IPv4 privado / link-local / metadata AWS/Cloudflare
  if (/^(10\.|127\.|169\.254\.|192\.168\.|0\.)/.test(lower)) {
    return true;
  }
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(lower)) {
    return true;
  }
  // IPv6 literals ou endereços numéricos puros
  if (lower.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(lower)) {
    return true;
  }
  return false;
}

/**
 * Valida o endpoint S3 do Filebase com proteção explícita contra SSRF:
 * apenas HTTPS, sem credenciais na URL, sem hosts privados/loopback,
 * restrito a domínios oficiais Filebase (*.filebase.com).
 */
export function validateFilebaseEndpoint(rawEndpoint: string): string | null {
  if (isPlaceholder(rawEndpoint)) return null;
  let url: URL;
  try {
    url = new URL(rawEndpoint.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.search || url.hash) return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;
  if (isPrivateOrLoopbackHost(url.hostname)) return null;

  const isAllowedHost = ALLOWED_S3_HOST_PATTERNS.some((pattern) =>
    pattern.test(url.hostname),
  );
  if (!isAllowedHost) return null;

  return `${url.protocol}//${url.host}`;
}

export function validateBucketName(rawBucket: string): string | null {
  if (isPlaceholder(rawBucket)) return null;
  const trimmed = rawBucket.trim();
  if (!BUCKET_REGEX.test(trimmed) || trimmed.includes('..')) {
    return null;
  }
  return trimmed;
}

export function resolveServerConfig(env: WorkerEnv): ResolvedServerConfig {
  // Padrão fail-closed: se APP_ENV não for explicitamente 'development', assume 'production'.
  const appEnv: 'development' | 'production' =
    env.APP_ENV?.trim().toLowerCase() === 'development' ? 'development' : 'production';

  const storageConfigured = Boolean(env.DB);

  const endpoint = validateFilebaseEndpoint(env.FILEBASE_ENDPOINT ?? '');
  const bucket = validateBucketName(env.FILEBASE_BUCKET ?? '');
  const region = (env.FILEBASE_REGION ?? 'us-east-1').trim() || 'us-east-1';
  const rawAccessKey = env.FILEBASE_ACCESS_KEY_ID?.trim() ?? '';
  const accessKeyId = !isPlaceholder(rawAccessKey) ? rawAccessKey : null;
  const rawSecretKey = env.FILEBASE_SECRET_ACCESS_KEY?.trim() ?? '';
  const secretAccessKey = !isPlaceholder(rawSecretKey) ? rawSecretKey : null;

  const filebase: FilebaseConfig | null =
    endpoint && bucket && accessKeyId && secretAccessKey
      ? { endpoint, region, bucket, accessKeyId, secretAccessKey }
      : null;

  const rawPepper = env.TOKEN_PEPPER?.trim() ?? '';
  const hasRealPepper = !isPlaceholder(rawPepper) && rawPepper.length >= 16;
  // Em produção: fail-closed se TOKEN_PEPPER estiver ausente, curto ou placeholder.
  // Fallback de desenvolvimento permitido APENAS quando APP_ENV === 'development'.
  const tokenPepper = hasRealPepper
    ? rawPepper
    : appEnv === 'development'
      ? 'mandou-bem-local-dev-pepper-only'
      : null;

  const rawAdmin = env.ADMIN_SECRET?.trim() ?? '';
  const adminSecret = !isPlaceholder(rawAdmin) && rawAdmin.length >= 16 ? rawAdmin : null;

  const allowedOrigins = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  return {
    appEnv,
    storageConfigured,
    mediaConfigured: filebase !== null,
    pepperConfigured: tokenPepper !== null,
    filebase,
    tokenPepper,
    adminSecret,
    allowedOrigins,
  };
}
