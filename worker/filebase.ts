import type { FilebaseConfig } from './config';
import { signS3Request } from './s3-sigv4';

const SAFE_OBJECT_KEY_REGEX = /^notes\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|gif)$/;
const SAFE_PUBLIC_FILENAME_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|gif)$/;

export function buildImageObjectKey(id: string, ext: string): string {
  const candidate = `notes/${id.toLowerCase()}.${ext.toLowerCase()}`;
  if (!SAFE_OBJECT_KEY_REGEX.test(candidate)) {
    throw new Error('Chave de objeto de imagem inválida.');
  }
  return candidate;
}

export function objectKeyToPublicFilename(key: string): string {
  if (!SAFE_OBJECT_KEY_REGEX.test(key)) {
    throw new Error('Chave de objeto inválida.');
  }
  return key.slice('notes/'.length);
}

export function publicFilenameToObjectKey(filename: string): string | null {
  if (!SAFE_PUBLIC_FILENAME_REGEX.test(filename)) {
    return null;
  }
  return `notes/${filename}`;
}

function buildScopedObjectUrl(config: FilebaseConfig, objectKey: string): URL {
  if (!SAFE_OBJECT_KEY_REGEX.test(objectKey)) {
    throw new Error('Chave de objeto fora do escopo permitido.');
  }
  return new URL(`${config.endpoint}/${config.bucket}/${objectKey}`);
}

export interface FilebaseStorageClient {
  uploadObject(objectKey: string, bytes: Uint8Array, contentType: string): Promise<void>;
  getObject(objectKey: string): Promise<Response>;
  deleteObject(objectKey: string): Promise<void>;
}

function extractSafeS3ErrorDetail(xmlBody: string): string {
  const code = xmlBody.match(/<Code>([^<]{1,80})<\/Code>/i)?.[1]?.trim();
  const message = xmlBody.match(/<Message>([^<]{1,160})<\/Message>/i)?.[1]?.trim();
  if (code && message) return `${code}: ${message}`;
  if (code) return code;
  if (message) return message;
  return '';
}

export function createFilebaseClient(
  config: FilebaseConfig,
  fetchImpl: typeof fetch = fetch,
): FilebaseStorageClient {
  return {
    async uploadObject(objectKey, bytes, contentType) {
      const url = buildScopedObjectUrl(config, objectKey);
      const signed = await signS3Request({
        method: 'PUT',
        url,
        region: config.region,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        payload: bytes,
        contentType,
      });

      const bodyCopy = new Uint8Array(bytes.byteLength);
      bodyCopy.set(bytes);

      const response = await fetchImpl(signed.url, {
        method: 'PUT',
        headers: signed.headers,
        body: bodyCopy.buffer,
      });

      if (!response.ok) {
        let detail = '';
        try {
          detail = extractSafeS3ErrorDetail(await response.text());
        } catch {
          // Ignora falha ao ler corpo de erro
        }
        throw new Error(
          `Falha ao enviar imagem ao Filebase (HTTP ${response.status}${detail ? ` - ${detail}` : ''}).`,
        );
      }
    },

    async getObject(objectKey) {
      const url = buildScopedObjectUrl(config, objectKey);
      const signed = await signS3Request({
        method: 'GET',
        url,
        region: config.region,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      });

      return fetchImpl(signed.url, {
        method: 'GET',
        headers: signed.headers,
      });
    },

    async deleteObject(objectKey) {
      const url = buildScopedObjectUrl(config, objectKey);
      const signed = await signS3Request({
        method: 'DELETE',
        url,
        region: config.region,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      });

      const response = await fetchImpl(signed.url, {
        method: 'DELETE',
        headers: signed.headers,
      });

      // S3 DELETE retorna 204 ou 200 (ou 404 se já removido)
      if (!response.ok && response.status !== 404) {
        throw new Error(`Falha ao remover objeto do Filebase (HTTP ${response.status}).`);
      }
    },
  };
}
