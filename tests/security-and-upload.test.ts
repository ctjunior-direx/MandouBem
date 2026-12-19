import { describe, expect, it } from 'vitest';
import {
  inspectRasterImage,
  MAX_IMAGE_BYTES,
} from '../src/shared/image-validation';
import {
  resolveServerConfig,
  validateBucketName,
  validateFilebaseEndpoint,
} from '../worker/config';
import {
  constantTimeEqual,
  hashOwnerToken,
  isValidOwnerTokenFormat,
} from '../worker/crypto';
import { signS3Request } from '../worker/s3-sigv4';

// Minimal valid 1x1 PNG header + IHDR
function makePngBytes(width = 64, height = 48): Uint8Array {
  const buf = new Uint8Array(24);
  // PNG signature
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR length = 13
  buf.set([0x00, 0x00, 0x00, 0x0d], 8);
  // IHDR type
  buf.set([0x49, 0x48, 0x44, 0x52], 12);
  // width BE
  buf[16] = (width >>> 24) & 0xff;
  buf[17] = (width >>> 16) & 0xff;
  buf[18] = (width >>> 8) & 0xff;
  buf[19] = width & 0xff;
  // height BE
  buf[20] = (height >>> 24) & 0xff;
  buf[21] = (height >>> 16) & 0xff;
  buf[22] = (height >>> 8) & 0xff;
  buf[23] = height & 0xff;
  return buf;
}

function makeGifBytes(width = 120, height = 90): Uint8Array {
  const buf = new Uint8Array(10);
  // GIF89a
  buf.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
  buf[6] = width & 0xff;
  buf[7] = (width >>> 8) & 0xff;
  buf[8] = height & 0xff;
  buf[9] = (height >>> 8) & 0xff;
  return buf;
}

describe('image validation & security', () => {
  it('accepts valid PNG and GIF magic bytes with safe dimensions', () => {
    const png = inspectRasterImage(makePngBytes(320, 240));
    expect(png.ok).toBe(true);
    if (png.ok) {
      expect(png.mime).toBe('image/png');
      expect(png.ext).toBe('png');
      expect(png.width).toBe(320);
      expect(png.height).toBe(240);
    }

    const gif = inspectRasterImage(makeGifBytes(100, 80));
    expect(gif.ok).toBe(true);
    if (gif.ok) {
      expect(gif.mime).toBe('image/gif');
      expect(gif.width).toBe(100);
    }
  });

  it('rejects SVG, HTML, oversized (>5MB) files, and decompression bombs', () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const svgRes = inspectRasterImage(svg);
    expect(svgRes.ok).toBe(false);
    if (!svgRes.ok) expect(svgRes.code).toBe('UNSUPPORTED_FORMAT');

    const html = new TextEncoder().encode('<!doctype html><html><body>xss</body></html>');
    const htmlRes = inspectRasterImage(html);
    expect(htmlRes.ok).toBe(false);

    const tooBig = new Uint8Array(MAX_IMAGE_BYTES + 1);
    tooBig.set(makePngBytes(10, 10), 0);
    const bigRes = inspectRasterImage(tooBig);
    expect(bigRes.ok).toBe(false);
    if (!bigRes.ok) expect(bigRes.code).toBe('FILE_TOO_LARGE');

    const bomb = makePngBytes(12000, 12000);
    const bombRes = inspectRasterImage(bomb);
    expect(bombRes.ok).toBe(false);
    if (!bombRes.ok) expect(bombRes.code).toBe('DIMENSIONS_TOO_LARGE');
  });

  it('enforces SSRF-safe Filebase endpoint and bucket validation', () => {
    expect(validateFilebaseEndpoint('https://s3.filebase.com')).toBe(
      'https://s3.filebase.com',
    );
    expect(validateFilebaseEndpoint('https://s3.filebase.io')).toBe(
      'https://s3.filebase.io',
    );
    expect(validateFilebaseEndpoint('http://s3.filebase.com')).toBeNull();
    expect(validateFilebaseEndpoint('https://127.0.0.1')).toBeNull();
    expect(validateFilebaseEndpoint('https://169.254.169.254')).toBeNull();
    expect(validateFilebaseEndpoint('https://localhost:9000')).toBeNull();
    expect(validateFilebaseEndpoint('https://user:pass@s3.filebase.com')).toBeNull();
    expect(validateFilebaseEndpoint('https://evil.example.com')).toBeNull();

    expect(validateBucketName('mandou-bem-media')).toBe('mandou-bem-media');
    expect(validateBucketName('REPLACE_WITH_YOUR_FILEBASE_BUCKET')).toBeNull();
    expect(validateBucketName('../etc/passwd')).toBeNull();
    expect(validateBucketName('INVALID_UPPER')).toBeNull();
  });

  it('defaults server config to fail-closed production including TOKEN_PEPPER, with explicit dev fallback only', () => {
    const prodEmpty = resolveServerConfig({});
    expect(prodEmpty.appEnv).toBe('production');
    expect(prodEmpty.storageConfigured).toBe(false);
    expect(prodEmpty.mediaConfigured).toBe(false);
    expect(prodEmpty.pepperConfigured).toBe(false);
    expect(prodEmpty.tokenPepper).toBeNull();

    const prodPlaceholder = resolveServerConfig({
      APP_ENV: 'production',
      TOKEN_PEPPER: 'replace-with-random-64-char-hex-secret',
    });
    expect(prodPlaceholder.pepperConfigured).toBe(false);
    expect(prodPlaceholder.tokenPepper).toBeNull();

    const prodShort = resolveServerConfig({
      APP_ENV: 'production',
      TOKEN_PEPPER: 'too-short',
    });
    expect(prodShort.pepperConfigured).toBe(false);
    expect(prodShort.tokenPepper).toBeNull();

    const devFallback = resolveServerConfig({ APP_ENV: 'development' });
    expect(devFallback.appEnv).toBe('development');
    expect(devFallback.pepperConfigured).toBe(true);
    expect(devFallback.tokenPepper).toBe('mandou-bem-local-dev-pepper-only');
  });

  it('signs S3 requests deterministically with AWS4-HMAC-SHA256', async () => {
    const fixedDate = new Date('2026-01-15T12:00:00.000Z');
    const signed1 = await signS3Request({
      method: 'PUT',
      url: new URL('https://s3.filebase.com/mandou-bem/notes/test.png'),
      region: 'us-east-1',
      accessKeyId: 'AKIAEXAMPLE12345',
      secretAccessKey: 'SECRETEXAMPLEKEY67890',
      payload: new Uint8Array([1, 2, 3, 4]),
      contentType: 'image/png',
      now: fixedDate,
    });
    const signed2 = await signS3Request({
      method: 'PUT',
      url: new URL('https://s3.filebase.com/mandou-bem/notes/test.png'),
      region: 'us-east-1',
      accessKeyId: 'AKIAEXAMPLE12345',
      secretAccessKey: 'SECRETEXAMPLEKEY67890',
      payload: new Uint8Array([1, 2, 3, 4]),
      contentType: 'image/png',
      now: fixedDate,
    });

    expect(signed1.headers['x-amz-date']).toBe('20260115T120000Z');
    expect(signed1.headers.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE12345\/20260115\/us-east-1\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    expect(signed1.headers.Authorization).toBe(signed2.headers.Authorization);
  });

  it('hashes ownership tokens irreversibly with pepper and compares in constant time', async () => {
    const rawToken = 'abcdefghijklmnopqrstuvwxyz0123456789_-ABCD';
    expect(isValidOwnerTokenFormat(rawToken)).toBe(true);
    expect(isValidOwnerTokenFormat('short')).toBe(false);

    const h1 = await hashOwnerToken(rawToken, 'pepper-1');
    const h2 = await hashOwnerToken(rawToken, 'pepper-1');
    const h3 = await hashOwnerToken(rawToken, 'pepper-2');

    expect(h1).toHaveLength(64);
    expect(h1).not.toBe(rawToken);
    expect(constantTimeEqual(h1, h2)).toBe(true);
    expect(constantTimeEqual(h1, h3)).toBe(false);
  });
});
