import type { D1Database, ExecutionContext } from '@cloudflare/workers-types';
import { inspectRasterImage, MAX_IMAGE_BYTES } from '../src/shared/image-validation';
import { normalizeNoteStyle, validateMessage } from '../src/shared/text-rules';
import type { CreateNotePlacement, NoteStyle } from '../src/shared/types';
import {
  resolveServerConfig,
  type FilebaseConfig,
  type WorkerEnv,
} from './config';
import {
  constantTimeEqual,
  generateId,
  hashClientIdentifier,
  hashOwnerToken,
  isValidOwnerTokenFormat,
} from './crypto';
import {
  buildImageObjectKey,
  createFilebaseClient,
  publicFilenameToObjectKey,
  type FilebaseStorageClient,
} from './filebase';
import { checkRateLimit, RATE_LIMIT_POLICIES } from './rate-limit';
import {
  createNote,
  getActiveImageMeta,
  listActiveStacks,
  moveNote,
  moveStack,
  prevalidatePlacement,
  purgeExpiredDeletedNotes,
  RepositoryError,
  softDeleteNote,
  undoSoftDeleteNote,
  updateNote,
  verifyNoteOwnershipForUpdate,
} from './repository';

const MAX_JSON_BODY_BYTES = 16 * 1024; // 16 KiB
const MAX_MULTIPART_BODY_BYTES = MAX_IMAGE_BYTES + 256 * 1024; // 5.25 MiB

const OWNER_TOKEN_HEADER = 'X-MandouBem-Token';
const ADMIN_SECRET_HEADER = 'X-MandouBem-Admin-Secret';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WorkerDependencies {
  createStorageClient?: (config: FilebaseConfig) => FilebaseStorageClient;
  now?: () => number;
}

function applySecurityHeaders(headers: Headers, isHtml = false): void {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isHtml) {
    headers.set(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
    );
  } else if (!headers.has('Content-Security-Policy')) {
    headers.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  }
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  applySecurityHeaders(headers, false);
  return new Response(JSON.stringify(body), { status, headers });
}

function errorResponse(
  error: string,
  message: string,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse({ error, message }, status, extraHeaders);
}

function isOriginAllowed(
  request: Request,
  requestUrl: URL,
  allowedOrigins: readonly string[],
): boolean {
  const origin = request.headers.get('Origin');
  if (origin) {
    if (origin === requestUrl.origin) return true;
    return allowedOrigins.includes(origin);
  }

  // Se Origin não veio (ex.: cliente não-browser ou fetch same-origin), exige Sec-Fetch-Site compatível quando presente
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return false;
  }

  const referer = request.headers.get('Referer');
  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      if (refOrigin === requestUrl.origin || allowedOrigins.includes(refOrigin)) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  return true;
}

async function readBoundedBytes(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const contentLength = request.headers.get('Content-Length');
  if (contentLength !== null) {
    const parsed = Number(contentLength);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > maxBytes) {
      return null;
    }
  }

  if (!request.body) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function parsePlacement(raw: unknown): CreateNotePlacement | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  if (candidate.kind === 'new-stack') {
    const x = Number(candidate.x);
    const y = Number(candidate.y);
    if (!Number.isInteger(x) || !Number.isInteger(y)) return null;
    return { kind: 'new-stack', x, y };
  }
  if (candidate.kind === 'merge-stack') {
    const stackId = candidate.stackId;
    const targetZone = candidate.targetZone;
    if (
      typeof stackId !== 'string' ||
      !UUID_REGEX.test(stackId) ||
      (targetZone !== 'pin' && targetZone !== 'edge')
    ) {
      return null;
    }
    return { kind: 'merge-stack', stackId, targetZone };
  }
  return null;
}

function getClientIp(request: Request): string {
  return (
    request.headers.get('CF-Connecting-IP') ??
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ??
    'unknown'
  );
}

function isAdminRequest(request: Request, adminSecret: string | null): boolean {
  if (!adminSecret) return false;
  const provided = request.headers.get(ADMIN_SECRET_HEADER);
  if (!provided) return false;
  return constantTimeEqual(provided, adminSecret);
}

export function createWorkerHandler(deps: WorkerDependencies = {}) {
  const storageFactory =
    deps.createStorageClient ?? ((cfg: FilebaseConfig) => createFilebaseClient(cfg));
  const getNow = deps.now ?? (() => Date.now());

  return {
    async fetch(
      request: Request,
      env: WorkerEnv,
      ctx?: ExecutionContext,
    ): Promise<Response> {
      const url = new URL(request.url);
      const config = resolveServerConfig(env);

      // Rotas de API
      if (url.pathname.startsWith('/api/')) {
        return handleApiRequest(request, url, env, config, storageFactory, getNow, ctx);
      }

      // Assets estáticos gerados pelo Vite
      if (env.ASSETS) {
        const assetResponse = await env.ASSETS.fetch(request);
        const headers = new Headers(assetResponse.headers);
        const contentType = headers.get('Content-Type') ?? '';
        applySecurityHeaders(headers, contentType.includes('text/html'));
        return new Response(assetResponse.body, {
          status: assetResponse.status,
          statusText: assetResponse.statusText,
          headers,
        });
      }

      return errorResponse(
        'ASSETS_UNCONFIGURED',
        'Ativos estáticos não configurados neste ambiente.',
        404,
      );
    },
  };
}

async function handleApiRequest(
  request: Request,
  url: URL,
  env: WorkerEnv,
  config: ReturnType<typeof resolveServerConfig>,
  storageFactory: (cfg: FilebaseConfig) => FilebaseStorageClient,
  getNow: () => number,
  ctx?: ExecutionContext,
): Promise<Response> {
  const method = request.method.toUpperCase();

  // Health check sempre responde com diagnóstico explícito (sem vazar segredos)
  if (url.pathname === '/api/health') {
    if (method !== 'GET') {
      return errorResponse('METHOD_NOT_ALLOWED', 'Método não permitido.', 405, {
        Allow: 'GET',
      });
    }
    const healthy = config.storageConfigured && config.pepperConfigured;
    return jsonResponse(
      {
        ok: healthy,
        mode: {
          storageConfigured: config.storageConfigured,
          mediaConfigured: config.mediaConfigured,
          pepperConfigured: config.pepperConfigured,
          appEnv: config.appEnv,
        },
      },
      healthy ? 200 : 503,
    );
  }

  // Fail-closed absoluto se D1 ou TOKEN_PEPPER (em produção) não estiverem configurados
  if (!env.DB) {
    return errorResponse(
      'BACKEND_UNCONFIGURED',
      config.appEnv === 'production'
        ? 'Banco D1 não configurado neste ambiente de produção. Operações bloqueadas.'
        : 'Banco D1 não configurado localmente.',
      503,
    );
  }

  if (!config.tokenPepper) {
    return errorResponse(
      'PEPPER_UNCONFIGURED',
      'Segredo TOKEN_PEPPER não configurado neste ambiente de produção. Operações bloqueadas.',
      503,
    );
  }

  const db = env.DB;
  const tokenPepper = config.tokenPepper;
  const now = getNow();
  const clientHash = await hashClientIdentifier(getClientIp(request), tokenPepper);

  // Proteção CSRF / Origin em mutações
  if (method === 'POST' || method === 'PATCH' || method === 'DELETE') {
    if (!isOriginAllowed(request, url, config.allowedOrigins)) {
      return errorResponse(
        'ORIGIN_FORBIDDEN',
        'Origem da requisição não autorizada.',
        403,
      );
    }
  }

  // GET /api/board
  if (url.pathname === '/api/board') {
    if (method !== 'GET') {
      return errorResponse('METHOD_NOT_ALLOWED', 'Método não permitido.', 405, {
        Allow: 'GET',
      });
    }

    const rl = await checkRateLimit(db, clientHash, RATE_LIMIT_POLICIES.readBoard, now);
    if (!rl.allowed) {
      return errorResponse(
        'RATE_LIMITED',
        'Muitas requisições em sequência. Aguarde alguns segundos.',
        429,
        { 'Retry-After': String(rl.retryAfterSec) },
      );
    }

    const limitParam = Number(url.searchParams.get('limit') ?? '200');
    const offsetParam = Number(url.searchParams.get('offset') ?? '0');
    const rawToken = request.headers.get(OWNER_TOKEN_HEADER);
    const ownerHash = isValidOwnerTokenFormat(rawToken)
      ? await hashOwnerToken(rawToken, tokenPepper)
      : null;

    const board = await listActiveStacks(
      db,
      ownerHash,
      Number.isFinite(limitParam) ? limitParam : 200,
      Number.isFinite(offsetParam) ? offsetParam : 0,
    );

    return jsonResponse({
      ...board,
      mode: {
        storageConfigured: config.storageConfigured,
        mediaConfigured: config.mediaConfigured,
        appEnv: config.appEnv,
      },
    });
  }

  // POST /api/notes
  if (url.pathname === '/api/notes') {
    if (method !== 'POST') {
      return errorResponse('METHOD_NOT_ALLOWED', 'Método não permitido.', 405, {
        Allow: 'POST',
      });
    }

    const rl = await checkRateLimit(db, clientHash, RATE_LIMIT_POLICIES.createNote, now);
    if (!rl.allowed) {
      return errorResponse(
        'RATE_LIMITED',
        'Limite temporário de novos recados atingido. Tente novamente em instantes.',
        429,
        { 'Retry-After': String(rl.retryAfterSec) },
      );
    }

    const rawToken = request.headers.get(OWNER_TOKEN_HEADER);
    if (!isValidOwnerTokenFormat(rawToken)) {
      return errorResponse(
        'INVALID_OWNER_TOKEN',
        'Token de autoria inválido ou ausente.',
        400,
      );
    }
    const ownerHash = await hashOwnerToken(rawToken, tokenPepper);

    const contentType = request.headers.get('Content-Type') ?? '';
    let rawMessage = '';
    let noteStyle: NoteStyle | undefined;
    let placement: CreateNotePlacement | null = null;
    let imageBytes: Uint8Array | null = null;

    if (contentType.includes('multipart/form-data')) {
      // Limita o stream bruto ANTES de chamar formData() (protege contra chunked sem Content-Length)
      const boundedBody = await readBoundedBytes(request, MAX_MULTIPART_BODY_BYTES);
      if (!boundedBody) {
        return errorResponse(
          'PAYLOAD_TOO_LARGE',
          'O envio excede o tamanho máximo permitido (5 MB para imagem).',
          413,
        );
      }

      const bodyCopy = new Uint8Array(boundedBody.byteLength);
      bodyCopy.set(boundedBody);
      const boundedRequest = new Request(request.url, {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body: bodyCopy.buffer,
      });

      let formData: FormData;
      try {
        formData = await boundedRequest.formData();
      } catch {
        return errorResponse('INVALID_FORM', 'Corpo multipart inválido.', 400);
      }

      const msgField = formData.get('message');
      const styleField = formData.get('style');
      const placementField = formData.get('placement');
      const imageField = formData.get('image');

      if (typeof msgField !== 'string' || typeof placementField !== 'string') {
        return errorResponse(
          'INVALID_PAYLOAD',
          'Campos obrigatórios ausentes no envio do recado.',
          400,
        );
      }

      rawMessage = msgField;
      if (typeof styleField === 'string' && styleField.trim().length > 0) {
        try {
          noteStyle = normalizeNoteStyle(JSON.parse(styleField));
        } catch {
          noteStyle = normalizeNoteStyle(null);
        }
      }
      try {
        placement = parsePlacement(JSON.parse(placementField));
      } catch {
        placement = null;
      }

      if (imageField !== null && typeof imageField !== 'string') {
        const fileObj = imageField as File;
        if (fileObj.size > MAX_IMAGE_BYTES) {
          return errorResponse(
            'FILE_TOO_LARGE',
            'A imagem ultrapassa o limite máximo de 5 MB.',
            413,
          );
        }
        const buf = await fileObj.arrayBuffer();
        if (buf.byteLength > MAX_IMAGE_BYTES) {
          return errorResponse(
            'FILE_TOO_LARGE',
            'A imagem ultrapassa o limite máximo de 5 MB.',
            413,
          );
        }
        if (buf.byteLength > 0) {
          imageBytes = new Uint8Array(buf);
        }
      }
    } else if (contentType.includes('application/json')) {
      const rawBytes = await readBoundedBytes(request, MAX_JSON_BODY_BYTES);
      if (!rawBytes) {
        return errorResponse('PAYLOAD_TOO_LARGE', 'Corpo JSON excede o limite.', 413);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(rawBytes));
      } catch {
        return errorResponse('INVALID_JSON', 'JSON malformado.', 400);
      }
      if (!parsed || typeof parsed !== 'object') {
        return errorResponse('INVALID_PAYLOAD', 'Payload inválido.', 400);
      }
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.message !== 'string') {
        return errorResponse('INVALID_PAYLOAD', 'Mensagem inválida.', 400);
      }
      rawMessage = obj.message;
      if ('style' in obj) {
        noteStyle = normalizeNoteStyle(obj.style);
      }
      placement = parsePlacement(obj.placement);
    } else {
      return errorResponse(
        'UNSUPPORTED_MEDIA_TYPE',
        'Use application/json ou multipart/form-data.',
        415,
      );
    }

    const msgCheck = validateMessage(rawMessage);
    if (!msgCheck.ok) {
      return errorResponse(
        msgCheck.errorCode ?? 'INVALID_MESSAGE',
        msgCheck.errorMessage ?? 'Mensagem inválida.',
        400,
      );
    }

    if (!placement) {
      return errorResponse(
        'INVALID_PLACEMENT',
        'Destino de posicionamento inválido.',
        400,
      );
    }

    // Valida imagem (magic bytes, dimensões, 5MB) ANTES de qualquer I/O externo
    let imageKey: string | null = null;
    let imageMime: string | null = null;
    if (imageBytes) {
      const inspection = inspectRasterImage(imageBytes);
      if (!inspection.ok) {
        const status = inspection.code === 'FILE_TOO_LARGE' ? 413 : 400;
        return errorResponse(inspection.code, inspection.message, status);
      }
      if (!config.filebase) {
        return errorResponse(
          'MEDIA_UNCONFIGURED',
          'O armazenamento de imagens Filebase S3 não está configurado neste servidor.',
          503,
        );
      }
      imageKey = buildImageObjectKey(generateId(), inspection.ext);
      imageMime = inspection.mime;
    }

    // Pré-valida colisão ou pilha alvo no D1 ANTES de enviar bytes ao Filebase
    try {
      await prevalidatePlacement(db, placement);
    } catch (err) {
      if (err instanceof RepositoryError) {
        return errorResponse(err.code, err.message, err.status);
      }
      throw err;
    }

    let storageClient: FilebaseStorageClient | null = null;
    if (imageBytes && imageKey && imageMime && config.filebase) {
      storageClient = storageFactory(config.filebase);
      try {
        await storageClient.uploadObject(imageKey, imageBytes, imageMime);
      } catch (err) {
        console.error(
          '[filebase] create upload failed:',
          err instanceof Error ? err.message : String(err),
        );
        return errorResponse(
          'IMAGE_UPLOAD_FAILED',
          'Não foi possível salvar a imagem no armazenamento. Seu texto foi mantido; tente novamente.',
          502,
        );
      }
    }

    try {
      const created = await createNote(db, {
        message: msgCheck.normalized,
        style: noteStyle,
        placement,
        ownerTokenHash: ownerHash,
        imageKey,
        imageMime,
        now,
      });

      schedulePurge(db, config.filebase, storageFactory, now, ctx);
      return jsonResponse(created, 201);
    } catch (err) {
      // Compensação obrigatória: remove objeto recém-enviado ao Filebase se a escrita no D1 falhar
      if (storageClient && imageKey) {
        try {
          await storageClient.deleteObject(imageKey);
        } catch {
          // Melhor esforço para evitar falha mascarando erro original
        }
      }
      if (err instanceof RepositoryError) {
        return errorResponse(err.code, err.message, err.status);
      }
      return errorResponse(
        'INTERNAL_ERROR',
        'Erro interno ao salvar o recado.',
        500,
      );
    }
  }

  // POST /api/notes/:id/move
  const moveMatch = /^\/api\/notes\/([^/]+)\/move$/.exec(url.pathname);
  if (moveMatch) {
    if (method !== 'POST') {
      return errorResponse('METHOD_NOT_ALLOWED', 'Método não permitido.', 405, {
        Allow: 'POST',
      });
    }

    const noteId = moveMatch[1] ?? '';
    if (!UUID_REGEX.test(noteId)) {
      return errorResponse('INVALID_ID', 'Identificador de recado inválido.', 400);
    }

    const rl = await checkRateLimit(db, clientHash, RATE_LIMIT_POLICIES.moveNote, now);
    if (!rl.allowed) {
      return errorResponse(
        'RATE_LIMITED',
        'Muitas movimentações em sequência. Aguarde instantes.',
        429,
        { 'Retry-After': String(rl.retryAfterSec) },
      );
    }

    const rawToken = request.headers.get(OWNER_TOKEN_HEADER);
    const ownerHash = isValidOwnerTokenFormat(rawToken)
      ? await hashOwnerToken(rawToken, tokenPepper)
      : null;
    const isAdmin = isAdminRequest(request, config.adminSecret);

    if (!ownerHash && !isAdmin) {
      return errorResponse('FORBIDDEN', 'Autenticação de autoria obrigatória.', 403);
    }

    const contentType = request.headers.get('Content-Type') ?? '';
    if (!contentType.includes('application/json')) {
      return errorResponse(
        'UNSUPPORTED_MEDIA_TYPE',
        'Use application/json para mover um recado.',
        415,
      );
    }

    const rawBytes = await readBoundedBytes(request, MAX_JSON_BODY_BYTES);
    if (!rawBytes) {
      return errorResponse('PAYLOAD_TOO_LARGE', 'Corpo JSON excede o limite.', 413);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(rawBytes));
    } catch {
      return errorResponse('INVALID_JSON', 'JSON malformado.', 400);
    }

    const placement =
      parsed && typeof parsed === 'object'
        ? parsePlacement((parsed as Record<string, unknown>).placement)
        : null;
    if (!placement) {
      return errorResponse(
        'INVALID_PLACEMENT',
        'Destino de posicionamento inválido.',
        400,
      );
    }

    try {
      const moved = await moveNote(db, noteId, placement, ownerHash, isAdmin, now);
      return jsonResponse(moved, 200);
    } catch (err) {
      if (err instanceof RepositoryError) {
        return errorResponse(err.code, err.message, err.status);
      }
      return errorResponse('INTERNAL_ERROR', 'Erro ao mover recado.', 500);
    }
  }

  // POST /api/stacks/:id/move
  const moveStackMatch = /^\/api\/stacks\/([^/]+)\/move$/.exec(url.pathname);
  if (moveStackMatch) {
    if (method !== 'POST') {
      return errorResponse('METHOD_NOT_ALLOWED', 'Método não permitido.', 405, {
        Allow: 'POST',
      });
    }

    const stackId = moveStackMatch[1] ?? '';
    if (!UUID_REGEX.test(stackId)) {
      return errorResponse('INVALID_ID', 'Identificador de pilha inválido.', 400);
    }

    const rl = await checkRateLimit(db, clientHash, RATE_LIMIT_POLICIES.moveNote, now);
    if (!rl.allowed) {
      return errorResponse(
        'RATE_LIMITED',
        'Muitas movimentações em sequência. Aguarde instantes.',
        429,
        { 'Retry-After': String(rl.retryAfterSec) },
      );
    }

    const rawToken = request.headers.get(OWNER_TOKEN_HEADER);
    const ownerHash = isValidOwnerTokenFormat(rawToken)
      ? await hashOwnerToken(rawToken, tokenPepper)
      : null;
    const isAdmin = isAdminRequest(request, config.adminSecret);

    if (!ownerHash && !isAdmin) {
      return errorResponse('FORBIDDEN', 'Autenticação de autoria obrigatória.', 403);
    }

    const contentType = request.headers.get('Content-Type') ?? '';
    if (!contentType.includes('application/json')) {
      return errorResponse(
        'UNSUPPORTED_MEDIA_TYPE',
        'Use application/json para mover uma pilha.',
        415,
      );
    }

    const rawBytes = await readBoundedBytes(request, MAX_JSON_BODY_BYTES);
    if (!rawBytes) {
      return errorResponse('PAYLOAD_TOO_LARGE', 'Corpo JSON excede o limite.', 413);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(rawBytes));
    } catch {
      return errorResponse('INVALID_JSON', 'JSON malformado.', 400);
    }

    const placement =
      parsed && typeof parsed === 'object'
        ? parsePlacement((parsed as Record<string, unknown>).placement)
        : null;
    if (!placement) {
      return errorResponse(
        'INVALID_PLACEMENT',
        'Destino de posicionamento inválido.',
        400,
      );
    }

    try {
      const moved = await moveStack(db, stackId, placement, ownerHash, isAdmin, now);
      return jsonResponse(moved, 200);
    } catch (err) {
      if (err instanceof RepositoryError) {
        return errorResponse(err.code, err.message, err.status);
      }
      return errorResponse('INTERNAL_ERROR', 'Erro ao mover pilha.', 500);
    }
  }

  // POST /api/notes/:id/undo
  const undoMatch = /^\/api\/notes\/([^/]+)\/undo$/.exec(url.pathname);
  if (undoMatch) {
    if (method !== 'POST') {
      return errorResponse('METHOD_NOT_ALLOWED', 'Método não permitido.', 405, {
        Allow: 'POST',
      });
    }

    const noteId = undoMatch[1] ?? '';
    if (!UUID_REGEX.test(noteId)) {
      return errorResponse('INVALID_ID', 'Identificador de recado inválido.', 400);
    }

    const rl = await checkRateLimit(db, clientHash, RATE_LIMIT_POLICIES.undoNote, now);
    if (!rl.allowed) {
      return errorResponse(
        'RATE_LIMITED',
        'Muitas tentativas de desfazer em sequência.',
        429,
        { 'Retry-After': String(rl.retryAfterSec) },
      );
    }

    const rawToken = request.headers.get(OWNER_TOKEN_HEADER);
    const ownerHash = isValidOwnerTokenFormat(rawToken)
      ? await hashOwnerToken(rawToken, tokenPepper)
      : null;
    const isAdmin = isAdminRequest(request, config.adminSecret);

    if (!ownerHash && !isAdmin) {
      return errorResponse('FORBIDDEN', 'Autenticação de autoria obrigatória.', 403);
    }

    try {
      const restored = await undoSoftDeleteNote(db, noteId, ownerHash, isAdmin, now);
      return jsonResponse(restored, 200);
    } catch (err) {
      if (err instanceof RepositoryError) {
        return errorResponse(err.code, err.message, err.status);
      }
      return errorResponse('INTERNAL_ERROR', 'Erro ao restaurar recado.', 500);
    }
  }

  // PATCH ou DELETE /api/notes/:id
  const noteItemMatch = /^\/api\/notes\/([^/]+)$/.exec(url.pathname);
  if (noteItemMatch) {
    if (method !== 'DELETE' && method !== 'PATCH') {
      return errorResponse('METHOD_NOT_ALLOWED', 'Método não permitido.', 405, {
        Allow: 'PATCH, DELETE',
      });
    }

    const noteId = noteItemMatch[1] ?? '';
    if (!UUID_REGEX.test(noteId)) {
      return errorResponse('INVALID_ID', 'Identificador de recado inválido.', 400);
    }

    if (method === 'PATCH') {
      const rl = await checkRateLimit(db, clientHash, RATE_LIMIT_POLICIES.moveNote, now);
      if (!rl.allowed) {
        return errorResponse(
          'RATE_LIMITED',
          'Muitas edições em sequência. Aguarde instantes.',
          429,
          { 'Retry-After': String(rl.retryAfterSec) },
        );
      }

      const rawToken = request.headers.get(OWNER_TOKEN_HEADER);
      const ownerHash = isValidOwnerTokenFormat(rawToken)
        ? await hashOwnerToken(rawToken, tokenPepper)
        : null;
      const isAdmin = isAdminRequest(request, config.adminSecret);

      if (!ownerHash && !isAdmin) {
        return errorResponse('FORBIDDEN', 'Autenticação de autoria obrigatória.', 403);
      }

      const contentType = request.headers.get('Content-Type') ?? '';
      let rawMessage = '';
      let noteStyle: NoteStyle | undefined;
      let removeImage = false;
      let imageBytes: Uint8Array | null = null;

      if (contentType.includes('multipart/form-data')) {
        const boundedBody = await readBoundedBytes(request, MAX_MULTIPART_BODY_BYTES);
        if (!boundedBody) {
          return errorResponse(
            'PAYLOAD_TOO_LARGE',
            'O envio excede o tamanho máximo permitido (5 MB para imagem).',
            413,
          );
        }

        const bodyCopy = new Uint8Array(boundedBody.byteLength);
        bodyCopy.set(boundedBody);
        const boundedRequest = new Request(request.url, {
          method: 'POST',
          headers: { 'Content-Type': contentType },
          body: bodyCopy.buffer,
        });

        let formData: FormData;
        try {
          formData = await boundedRequest.formData();
        } catch {
          return errorResponse('INVALID_FORM', 'Corpo multipart inválido.', 400);
        }

        const msgField = formData.get('message');
        const styleField = formData.get('style');
        const removeField = formData.get('removeImage');
        const imageField = formData.get('image');

        if (typeof msgField !== 'string') {
          return errorResponse('INVALID_PAYLOAD', 'Mensagem obrigatória.', 400);
        }
        rawMessage = msgField;
        removeImage = removeField === 'true';
        if (typeof styleField === 'string' && styleField.trim().length > 0) {
          try {
            noteStyle = normalizeNoteStyle(JSON.parse(styleField));
          } catch {
            noteStyle = normalizeNoteStyle(null);
          }
        }
        if (imageField !== null && typeof imageField !== 'string') {
          const fileObj = imageField as File;
          if (fileObj.size > MAX_IMAGE_BYTES) {
            return errorResponse(
              'FILE_TOO_LARGE',
              'A imagem ultrapassa o limite máximo de 5 MB.',
              413,
            );
          }
          const buf = await fileObj.arrayBuffer();
          if (buf.byteLength > MAX_IMAGE_BYTES) {
            return errorResponse(
              'FILE_TOO_LARGE',
              'A imagem ultrapassa o limite máximo de 5 MB.',
              413,
            );
          }
          if (buf.byteLength > 0) {
            imageBytes = new Uint8Array(buf);
          }
        }
      } else if (contentType.includes('application/json')) {
        const rawBytes = await readBoundedBytes(request, MAX_JSON_BODY_BYTES);
        if (!rawBytes) {
          return errorResponse('PAYLOAD_TOO_LARGE', 'Corpo JSON excede o limite.', 413);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(new TextDecoder().decode(rawBytes));
        } catch {
          return errorResponse('INVALID_JSON', 'JSON malformado.', 400);
        }
        if (!parsed || typeof parsed !== 'object') {
          return errorResponse('INVALID_PAYLOAD', 'Payload inválido.', 400);
        }
        const obj = parsed as Record<string, unknown>;
        if (typeof obj.message !== 'string') {
          return errorResponse('INVALID_PAYLOAD', 'Mensagem inválida.', 400);
        }
        rawMessage = obj.message;
        removeImage = obj.removeImage === true;
        if ('style' in obj) {
          noteStyle = normalizeNoteStyle(obj.style);
        }
      } else {
        return errorResponse(
          'UNSUPPORTED_MEDIA_TYPE',
          'Use application/json ou multipart/form-data.',
          415,
        );
      }

      const msgCheck = validateMessage(rawMessage);
      if (!msgCheck.ok) {
        return errorResponse(
          msgCheck.errorCode ?? 'INVALID_MESSAGE',
          msgCheck.errorMessage ?? 'Mensagem inválida.',
          400,
        );
      }

      try {
        await verifyNoteOwnershipForUpdate(db, noteId, ownerHash, isAdmin);
      } catch (err) {
        if (err instanceof RepositoryError) {
          return errorResponse(err.code, err.message, err.status);
        }
        throw err;
      }

      let nextImageKey: string | null | undefined;
      let nextImageMime: string | null | undefined;
      let storageClient: FilebaseStorageClient | null = null;

      if (imageBytes) {
        const inspection = inspectRasterImage(imageBytes);
        if (!inspection.ok) {
          const status = inspection.code === 'FILE_TOO_LARGE' ? 413 : 400;
          return errorResponse(inspection.code, inspection.message, status);
        }
        if (!config.filebase) {
          return errorResponse(
            'MEDIA_UNCONFIGURED',
            'O armazenamento de imagens Filebase S3 não está configurado neste servidor.',
            503,
          );
        }
        nextImageKey = buildImageObjectKey(generateId(), inspection.ext);
        nextImageMime = inspection.mime;
        storageClient = storageFactory(config.filebase);
        try {
          await storageClient.uploadObject(nextImageKey, imageBytes, nextImageMime);
        } catch (err) {
          console.error(
            '[filebase] update upload failed:',
            err instanceof Error ? err.message : String(err),
          );
          return errorResponse(
            'IMAGE_UPLOAD_FAILED',
            'Não foi possível salvar a nova imagem. Tente novamente.',
            502,
          );
        }
      } else if (removeImage) {
        nextImageKey = null;
        nextImageMime = null;
      }

      try {
        const updated = await updateNote(db, {
          noteId,
          message: msgCheck.normalized,
          style: noteStyle,
          requesterOwnerHash: ownerHash,
          isAdmin,
          ...(nextImageKey !== undefined
            ? { imageKey: nextImageKey, imageMime: nextImageMime ?? null }
            : {}),
        });

        if (updated.replacedImageKey && config.filebase) {
          const cleanupClient = storageClient ?? storageFactory(config.filebase);
          const cleanupPromise = cleanupClient
            .deleteObject(updated.replacedImageKey)
            .catch(() => {});
          if (ctx) {
            ctx.waitUntil(cleanupPromise);
          } else {
            await cleanupPromise;
          }
        }

        return jsonResponse({ note: updated.note, stack: updated.stack }, 200);
      } catch (err) {
        if (storageClient && nextImageKey) {
          try {
            await storageClient.deleteObject(nextImageKey);
          } catch {
            // Melhor esforço
          }
        }
        if (err instanceof RepositoryError) {
          return errorResponse(err.code, err.message, err.status);
        }
        return errorResponse('INTERNAL_ERROR', 'Erro ao atualizar recado.', 500);
      }
    }

    const rl = await checkRateLimit(db, clientHash, RATE_LIMIT_POLICIES.deleteNote, now);
    if (!rl.allowed) {
      return errorResponse(
        'RATE_LIMITED',
        'Muitas remoções em sequência. Aguarde instantes.',
        429,
        { 'Retry-After': String(rl.retryAfterSec) },
      );
    }

    const rawToken = request.headers.get(OWNER_TOKEN_HEADER);
    const ownerHash = isValidOwnerTokenFormat(rawToken)
      ? await hashOwnerToken(rawToken, tokenPepper)
      : null;
    const isAdmin = isAdminRequest(request, config.adminSecret);

    if (!ownerHash && !isAdmin) {
      return errorResponse('FORBIDDEN', 'Autenticação de autoria obrigatória.', 403);
    }

    try {
      const deleted = await softDeleteNote(db, noteId, ownerHash, isAdmin, now);
      schedulePurge(db, config.filebase, storageFactory, now, ctx);
      return jsonResponse(deleted, 200);
    } catch (err) {
      if (err instanceof RepositoryError) {
        return errorResponse(err.code, err.message, err.status);
      }
      return errorResponse('INTERNAL_ERROR', 'Erro ao remover recado.', 500);
    }
  }

  // GET /api/images/:filename (proxy autenticado SigV4 para bucket privado Filebase)
  const imageMatch = /^\/api\/images\/([^/]+)$/.exec(url.pathname);
  if (imageMatch) {
    if (method !== 'GET') {
      return errorResponse('METHOD_NOT_ALLOWED', 'Método não permitido.', 405, {
        Allow: 'GET',
      });
    }

    const rl = await checkRateLimit(db, clientHash, RATE_LIMIT_POLICIES.readImage, now);
    if (!rl.allowed) {
      return errorResponse('RATE_LIMITED', 'Limite temporário atingido.', 429, {
        'Retry-After': String(rl.retryAfterSec),
      });
    }

    const objectKey = publicFilenameToObjectKey(imageMatch[1] ?? '');
    if (!objectKey) {
      return errorResponse('NOT_FOUND', 'Imagem não encontrada.', 404);
    }

    if (!config.filebase) {
      return errorResponse(
        'MEDIA_UNCONFIGURED',
        'Armazenamento de imagens não configurado.',
        503,
      );
    }

    // Garante que a imagem pertence a um recado ativo (remoção revoga acesso imediatamente)
    const activeMeta = await getActiveImageMeta(db, objectKey);
    if (!activeMeta) {
      return errorResponse('NOT_FOUND', 'Imagem não encontrada.', 404);
    }

    const storageClient = storageFactory(config.filebase);
    let upstream: Response;
    try {
      upstream = await storageClient.getObject(objectKey);
    } catch {
      return errorResponse('UPSTREAM_ERROR', 'Erro ao recuperar imagem.', 502);
    }

    if (!upstream.ok) {
      return errorResponse('NOT_FOUND', 'Imagem indisponível.', 404);
    }

    const headers = new Headers({
      'Content-Type': activeMeta.imageMime,
      'Content-Disposition': 'inline',
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    applySecurityHeaders(headers, false);
    return new Response(upstream.body, { status: 200, headers });
  }

  return errorResponse('NOT_FOUND', 'Rota de API não encontrada.', 404);
}

function schedulePurge(
  db: D1Database,
  filebase: FilebaseConfig | null,
  storageFactory: (cfg: FilebaseConfig) => FilebaseStorageClient,
  now: number,
  ctx?: ExecutionContext,
): void {
  const task = (async () => {
    try {
      const expiredImageKeys = await purgeExpiredDeletedNotes(db, now, 15);
      if (filebase && expiredImageKeys.length > 0) {
        const client = storageFactory(filebase);
        for (const key of expiredImageKeys) {
          try {
            await client.deleteObject(key);
          } catch {
            // Melhor esforço; lote limitado
          }
        }
      }
    } catch {
      // Não impacta a resposta principal
    }
  })();

  if (ctx) {
    ctx.waitUntil(task);
  }
}

export default createWorkerHandler();
