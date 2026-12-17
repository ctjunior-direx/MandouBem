/**
 * Validação de imagens raster seguras (compartilhada entre frontend e backend).
 * Aceita apenas JPEG, PNG, WebP e GIF verificados por magic bytes, limite de 5MB
 * e dimensões máximas seguras contra decompression bombs.
 * Rejeita SVG, HTML, scripts e arquivos corrompidos.
 */

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MiB
export const MAX_IMAGE_DIMENSION = 8192;

export type AllowedImageMime =
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'
  | 'image/gif';

export const ALLOWED_IMAGE_MIMES: readonly AllowedImageMime[] = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
] as const;

export const MIME_TO_EXT: Record<AllowedImageMime, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export interface ImageInspectionSuccess {
  ok: true;
  mime: AllowedImageMime;
  ext: string;
  byteLength: number;
  width: number;
  height: number;
}

export interface ImageInspectionFailure {
  ok: false;
  code:
    | 'EMPTY_FILE'
    | 'FILE_TOO_LARGE'
    | 'UNSUPPORTED_FORMAT'
    | 'INVALID_IMAGE_HEADER'
    | 'DIMENSIONS_TOO_LARGE';
  message: string;
}

export type ImageInspectionResult = ImageInspectionSuccess | ImageInspectionFailure;

function matchesBytes(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  if (bytes.length < offset + expected.length) {
    return false;
  }
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[offset + i] !== expected[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Detecta o tipo raster exclusivamente por magic bytes (nunca confia em Content-Type ou extensão).
 */
export function detectRasterMime(bytes: Uint8Array): AllowedImageMime | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (matchesBytes(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (matchesBytes(bytes, 0, [0xff, 0xd8, 0xff])) {
    return 'image/jpeg';
  }
  // GIF87a / GIF89a
  if (
    matchesBytes(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    matchesBytes(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  ) {
    return 'image/gif';
  }
  // WebP: RIFF....WEBP
  if (
    matchesBytes(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
    matchesBytes(bytes, 8, [0x57, 0x45, 0x42, 0x50])
  ) {
    return 'image/webp';
  }
  return null;
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) >>> 0) +
    ((bytes[offset + 1] ?? 0) << 16) +
    ((bytes[offset + 2] ?? 0) << 8) +
    (bytes[offset + 3] ?? 0)
  );
}

function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  // IHDR chunk começa em byte 12
  if (!matchesBytes(bytes, 12, [0x49, 0x48, 0x44, 0x52])) return null;
  const width = readUint32BE(bytes, 16);
  const height = readUint32BE(bytes, 20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function parseGifDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 10) return null;
  const width = readUint16LE(bytes, 6);
  const height = readUint16LE(bytes, 8);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function parseJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      return null;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) return null;
    const marker = bytes[offset] ?? 0;
    offset += 1;

    // Marcadores sem comprimento (RST, SOI, EOI, TEM)
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }

    if (offset + 2 > bytes.length) return null;
    const length = readUint16BE(bytes, offset);
    if (length < 2 || offset + length > bytes.length) return null;

    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);

    if (isSof) {
      if (offset + 7 > bytes.length) return null;
      const height = readUint16BE(bytes, offset + 3);
      const width = readUint16BE(bytes, offset + 5);
      if (width <= 0 || height <= 0) return null;
      return { width, height };
    }

    offset += length;
  }
  return null;
}

function parseWebpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 30) return null;
  // VP8X (extended)
  if (matchesBytes(bytes, 12, [0x56, 0x50, 0x38, 0x58])) {
    const widthMinus1 =
      (bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16);
    const heightMinus1 =
      (bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16);
    return { width: widthMinus1 + 1, height: heightMinus1 + 1 };
  }
  // VP8 (lossy)
  if (matchesBytes(bytes, 12, [0x56, 0x50, 0x38, 0x20])) {
    if (!matchesBytes(bytes, 23, [0x9d, 0x01, 0x2a])) return null;
    const width = readUint16LE(bytes, 26) & 0x3fff;
    const height = readUint16LE(bytes, 28) & 0x3fff;
    if (width <= 0 || height <= 0) return null;
    return { width, height };
  }
  // VP8L (lossless)
  if (matchesBytes(bytes, 12, [0x56, 0x50, 0x38, 0x4c])) {
    if (bytes[20] !== 0x2f) return null;
    const b0 = bytes[21] ?? 0;
    const b1 = bytes[22] ?? 0;
    const b2 = bytes[23] ?? 0;
    const b3 = bytes[24] ?? 0;
    const width = (b0 | ((b1 & 0x3f) << 8)) + 1;
    const height = (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)) + 1;
    return { width, height };
  }
  return null;
}

/**
 * Inspeciona um buffer de imagem garantindo formato raster seguro, tamanho <= 5MB e dimensões válidas.
 */
export function inspectRasterImage(bytes: Uint8Array): ImageInspectionResult {
  if (bytes.byteLength === 0) {
    return {
      ok: false,
      code: 'EMPTY_FILE',
      message: 'A imagem selecionada está vazia.',
    };
  }

  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      code: 'FILE_TOO_LARGE',
      message: 'A imagem ultrapassa o limite máximo de 5 MB.',
    };
  }

  const mime = detectRasterMime(bytes);
  if (!mime) {
    return {
      ok: false,
      code: 'UNSUPPORTED_FORMAT',
      message: 'Formato não suportado. Envie apenas imagem JPG, PNG, WebP ou GIF.',
    };
  }

  let dims: { width: number; height: number } | null = null;
  switch (mime) {
    case 'image/png':
      dims = parsePngDimensions(bytes);
      break;
    case 'image/jpeg':
      dims = parseJpegDimensions(bytes);
      break;
    case 'image/gif':
      dims = parseGifDimensions(bytes);
      break;
    case 'image/webp':
      dims = parseWebpDimensions(bytes);
      break;
  }

  if (!dims) {
    return {
      ok: false,
      code: 'INVALID_IMAGE_HEADER',
      message: 'Arquivo de imagem inválido ou corrompido.',
    };
  }

  if (dims.width > MAX_IMAGE_DIMENSION || dims.height > MAX_IMAGE_DIMENSION) {
    return {
      ok: false,
      code: 'DIMENSIONS_TOO_LARGE',
      message: `As dimensões da imagem excedem o limite seguro de ${MAX_IMAGE_DIMENSION}px.`,
    };
  }

  return {
    ok: true,
    mime,
    ext: MIME_TO_EXT[mime],
    byteLength: bytes.byteLength,
    width: dims.width,
    height: dims.height,
  };
}
