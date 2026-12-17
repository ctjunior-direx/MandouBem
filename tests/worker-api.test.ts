import type {
  D1Database,
  D1PreparedStatement,
  D1Result,
} from '@cloudflare/workers-types';
import { describe, expect, it } from 'vitest';
import { doStacksCollide } from '../src/shared/board-geometry';
import type { WorkerEnv } from '../worker/config';
import type { FilebaseStorageClient } from '../worker/filebase';
import { createWorkerHandler } from '../worker/index';

interface StackRow {
  id: string;
  x: number;
  y: number;
  pin_color: string;
  rotation: number;
  created_at: number;
  deleted_at: number | null;
}

interface NoteRow {
  id: string;
  stack_id: string;
  message: string;
  style_json: string | null;
  image_key: string | null;
  image_mime: string | null;
  owner_token_hash: string;
  created_at: number;
  deleted_at: number | null;
  undo_expires_at: number | null;
}

interface RateLimitRow {
  bucket_key: string;
  count: number;
  reset_at: number;
}

/**
 * In-memory D1Database test double supporting atomic SQLite batch/conditional DML
 * used by repository.ts & rate-limit.ts, including serialized write lock semantics.
 */
class MockD1Database {
  stacks: StackRow[] = [];
  notes: NoteRow[] = [];
  rateLimits = new Map<string, RateLimitRow>();
  failNextNoteInsert = false;
  /** Optional async delay injected on prevalidation SELECTs to expose interleaving races */
  precheckDelayMs = 0;

  prepare(query: string): D1PreparedStatement {
    let params: unknown[] = [];

    const stmt = {
      bind(...values: unknown[]) {
        params = values;
        return stmt;
      },
      first: async <T = unknown>(): Promise<T | null> => {
        if (this.precheckDelayMs > 0 && query.trim().startsWith('SELECT')) {
          await new Promise((r) => setTimeout(r, this.precheckDelayMs));
        }
        const res = this.execute<T>(query, params);
        return res[0] ?? null;
      },
      all: async <T = unknown>(): Promise<D1Result<T>> => {
        if (this.precheckDelayMs > 0 && query.trim().startsWith('SELECT')) {
          await new Promise((r) => setTimeout(r, this.precheckDelayMs));
        }
        const results = this.execute<T>(query, params);
        return {
          results,
          success: true,
          meta: {} as D1Result<T>['meta'],
        };
      },
      run: async (): Promise<D1Result<unknown>> => {
        this.execute(query, params);
        return {
          results: [],
          success: true,
          meta: {} as D1Result<unknown>['meta'],
        };
      },
      raw: async (): Promise<unknown[][]> => {
        return [];
      },
      __getRaw: () => ({ query, params }),
    };

    return stmt as unknown as D1PreparedStatement;
  }

  /**
   * Simulates SQLite atomic batch execution: all statements inside a single batch
   * execute synchronously without yielding to another interleaved Worker request,
   * and roll back on thrown error.
   */
  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const stacksBackup = structuredClone(this.stacks);
    const notesBackup = structuredClone(this.notes);
    try {
      const out: D1Result<T>[] = [];
      for (const st of statements) {
        const raw = (st as unknown as { __getRaw: () => { query: string; params: unknown[] } }).__getRaw();
        const results = this.execute<T>(raw.query, raw.params);
        out.push({
          results,
          success: true,
          meta: {} as D1Result<T>['meta'],
        });
      }
      return out;
    } catch (err) {
      this.stacks = stacksBackup;
      this.notes = notesBackup;
      throw err;
    }
  }

  private execute<T>(rawSql: string, params: unknown[]): T[] {
    const sql = rawSql.replace(/\s+/g, ' ').trim();

    if (sql.startsWith('INSERT INTO rate_limits')) {
      const [bucketKey, nextResetAt, now] = params as [string, number, number];
      const existing = this.rateLimits.get(bucketKey);
      let row: RateLimitRow;
      if (!existing || existing.reset_at <= now) {
        row = { bucket_key: bucketKey, count: 1, reset_at: nextResetAt };
      } else {
        row = {
          bucket_key: bucketKey,
          count: existing.count + 1,
          reset_at: existing.reset_at,
        };
      }
      this.rateLimits.set(bucketKey, row);
      return [{ count: row.count, reset_at: row.reset_at } as T];
    }

    if (sql === 'SELECT COUNT(*) as total FROM stacks WHERE deleted_at IS NULL') {
      const total = this.stacks.filter((s) => s.deleted_at === null).length;
      return [{ total } as T];
    }

    if (sql.includes('FROM notes n INNER JOIN stacks s ON s.id = n.stack_id WHERE n.deleted_at IS NULL AND s.deleted_at IS NULL')) {
      const activeStackIds = new Set(
        this.stacks.filter((s) => s.deleted_at === null).map((s) => s.id),
      );
      const total = this.notes.filter(
        (n) => n.deleted_at === null && activeStackIds.has(n.stack_id),
      ).length;
      return [{ total } as T];
    }

    if (sql.startsWith('SELECT id, x, y, pin_color, rotation, created_at, deleted_at FROM stacks WHERE deleted_at IS NULL ORDER BY')) {
      const [limit, offset] = params as [number, number];
      const rows = this.stacks
        .filter((s) => s.deleted_at === null)
        .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
        .slice(offset, offset + limit);
      return rows as T[];
    }

    if (sql.startsWith('SELECT id, x, y, created_at FROM stacks WHERE deleted_at IS NULL')) {
      return this.stacks
        .filter((s) => s.deleted_at === null)
        .map(({ id, x, y, created_at }) => ({ id, x, y, created_at })) as T[];
    }

    if (sql.startsWith('SELECT id FROM stacks WHERE id = ?1 AND deleted_at IS NULL')) {
      const [id] = params as [string];
      const found = this.stacks.find((s) => s.id === id && s.deleted_at === null);
      return found ? ([{ id: found.id }] as T[]) : [];
    }

    if (sql.startsWith('SELECT deleted_at FROM stacks WHERE id = ?1')) {
      const [id] = params as [string];
      const found = this.stacks.find((s) => s.id === id);
      return found ? ([{ deleted_at: found.deleted_at }] as T[]) : [];
    }

    if (sql.startsWith('SELECT id, x, y, pin_color, rotation, created_at, deleted_at FROM stacks WHERE id = ?1 AND deleted_at IS NULL')) {
      const [id] = params as [string];
      const found = this.stacks.find((s) => s.id === id && s.deleted_at === null);
      return found ? ([found] as T[]) : [];
    }

    if (sql.startsWith('SELECT id, x, y, pin_color, rotation, created_at, deleted_at FROM stacks WHERE id = ?1')) {
      const [id] = params as [string];
      const found = this.stacks.find((s) => s.id === id);
      return found ? ([found] as T[]) : [];
    }

    // Atomic conditional INSERT INTO stacks ... SELECT ... WHERE NOT EXISTS (collision)
    if (sql.startsWith('INSERT INTO stacks (id, x, y, pin_color, rotation, created_at, deleted_at) SELECT')) {
      const [id, x, y, pin_color, rotation, created_at, minDx, minDy] = params as [
        string,
        number,
        number,
        string,
        number,
        number,
        number,
        number,
      ];
      const hasCollision = this.stacks.some(
        (other) =>
          other.deleted_at === null &&
          Math.abs(other.x - x) < minDx &&
          Math.abs(other.y - y) < minDy,
      );
      if (!hasCollision) {
        this.stacks.push({
          id,
          x,
          y,
          pin_color,
          rotation,
          created_at,
          deleted_at: null,
        });
      }
      return [];
    }

    // Atomic conditional INSERT INTO notes ... SELECT ... WHERE EXISTS (active stack)
    if (sql.startsWith('INSERT INTO notes (id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at) SELECT')) {
      if (this.failNextNoteInsert) {
        this.failNextNoteInsert = false;
        throw new Error('Simulated D1 insert failure');
      }
      const [id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at] =
        params as [string, string, string, string | null, string | null, string | null, string, number];
      const stackActive = this.stacks.some(
        (s) => s.id === stack_id && s.deleted_at === null,
      );
      if (stackActive) {
        this.notes.push({
          id,
          stack_id,
          message,
          style_json,
          image_key,
          image_mime,
          owner_token_hash,
          created_at,
          deleted_at: null,
          undo_expires_at: null,
        });
      }
      return [];
    }

    if (sql.startsWith('SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at FROM notes WHERE id = ?1 AND deleted_at IS NULL')) {
      const [id] = params as [string];
      const found = this.notes.find((n) => n.id === id && n.deleted_at === null);
      return found ? ([found] as T[]) : [];
    }

    if (sql.startsWith('SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at FROM notes WHERE deleted_at IS NULL AND stack_id IN')) {
      const ids = new Set(params as string[]);
      const rows = this.notes
        .filter((n) => n.deleted_at === null && ids.has(n.stack_id))
        .sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id));
      return rows as T[];
    }

    if (sql.startsWith('SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at FROM notes WHERE stack_id = ?1 AND deleted_at IS NULL')) {
      const [stackId] = params as [string];
      const rows = this.notes
        .filter((n) => n.stack_id === stackId && n.deleted_at === null)
        .sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id));
      return rows as T[];
    }

    if (sql.startsWith('SELECT id, stack_id, owner_token_hash, deleted_at FROM notes WHERE id = ?1')) {
      const [id] = params as [string];
      const found = this.notes.find((n) => n.id === id);
      return found ? ([found] as T[]) : [];
    }

    if (sql.startsWith('SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at FROM notes WHERE id = ?1')) {
      const [id] = params as [string];
      const found = this.notes.find((n) => n.id === id);
      return found ? ([found] as T[]) : [];
    }

    if (sql.startsWith('UPDATE notes SET deleted_at = ?1, undo_expires_at = ?2 WHERE id = ?3')) {
      const [deleted_at, undo_expires_at, id] = params as [number, number, string];
      const found = this.notes.find((n) => n.id === id && n.deleted_at === null);
      if (found) {
        found.deleted_at = deleted_at;
        found.undo_expires_at = undo_expires_at;
      }
      return [];
    }

    if (sql.startsWith('UPDATE notes SET message = ?1, style_json = ?2, image_key = ?3, image_mime = ?4 WHERE id = ?5 AND deleted_at IS NULL')) {
      const [message, style_json, image_key, image_mime, id] = params as [
        string,
        string | null,
        string | null,
        string | null,
        string,
      ];
      const found = this.notes.find((n) => n.id === id && n.deleted_at === null);
      if (found) {
        found.message = message;
        found.style_json = style_json;
        found.image_key = image_key;
        found.image_mime = image_mime;
      }
      return [];
    }

    if (sql.startsWith('SELECT COUNT(*) as total FROM notes WHERE stack_id = ?1 AND deleted_at IS NULL')) {
      const [stackId] = params as [string];
      const total = this.notes.filter(
        (n) => n.stack_id === stackId && n.deleted_at === null,
      ).length;
      return [{ total } as T];
    }

    // Atomic conditional single-note stack reposition
    if (sql.startsWith('UPDATE stacks SET x = ?1, y = ?2 WHERE id = ?3 AND deleted_at IS NULL')) {
      const [x, y, id, minDx, minDy] = params as [number, number, string, number, number];
      const stack = this.stacks.find((s) => s.id === id && s.deleted_at === null);
      if (stack) {
        const activeCount = this.notes.filter(
          (n) => n.stack_id === id && n.deleted_at === null,
        ).length;
        const hasCollision = this.stacks.some(
          (other) =>
            other.id !== id &&
            other.deleted_at === null &&
            Math.abs(other.x - x) < minDx &&
            Math.abs(other.y - y) < minDy,
        );
        if (activeCount === 1 && !hasCollision) {
          stack.x = x;
          stack.y = y;
        }
      }
      return [];
    }

    // Atomic conditional move of note to target active stack
    if (sql.startsWith('UPDATE notes SET stack_id = ?1 WHERE id = ?2 AND stack_id = ?3 AND deleted_at IS NULL')) {
      const [targetStackId, noteId, sourceStackId] = params as [string, string, string];
      const targetActive = this.stacks.some(
        (s) => s.id === targetStackId && s.deleted_at === null,
      );
      if (targetActive) {
        const note = this.notes.find(
          (n) => n.id === noteId && n.stack_id === sourceStackId && n.deleted_at === null,
        );
        if (note) {
          note.stack_id = targetStackId;
        }
      }
      return [];
    }

    // Atomic conditional soft-delete of stack if no remaining active notes
    if (sql.startsWith('UPDATE stacks SET deleted_at = ?1 WHERE id = ?2 AND deleted_at IS NULL AND NOT EXISTS')) {
      const [deleted_at, id] = params as [number, string];
      const stack = this.stacks.find((s) => s.id === id && s.deleted_at === null);
      const hasActiveNotes = this.notes.some(
        (n) => n.stack_id === id && n.deleted_at === null,
      );
      if (stack && !hasActiveNotes) {
        stack.deleted_at = deleted_at;
      }
      return [];
    }

    // Atomic conditional restore of stack only if no active colliding stack exists
    if (sql.startsWith('UPDATE stacks SET deleted_at = NULL WHERE id = ?1 AND deleted_at IS NOT NULL AND NOT EXISTS')) {
      const [id, minDx, minDy] = params as [string, number, number];
      const stack = this.stacks.find((s) => s.id === id && s.deleted_at !== null);
      if (stack) {
        const hasCollision = this.stacks.some(
          (other) =>
            other.id !== id &&
            other.deleted_at === null &&
            Math.abs(other.x - stack.x) < minDx &&
            Math.abs(other.y - stack.y) < minDy,
        );
        if (!hasCollision) {
          stack.deleted_at = null;
        }
      }
      return [];
    }

    // Atomic conditional restore of note only if stack is active and undo not expired
    if (sql.startsWith('UPDATE notes SET deleted_at = NULL, undo_expires_at = NULL WHERE id = ?1 AND deleted_at IS NOT NULL')) {
      const [id, now] = params as [string, number];
      const note = this.notes.find(
        (n) =>
          n.id === id &&
          n.deleted_at !== null &&
          n.undo_expires_at !== null &&
          n.undo_expires_at >= now,
      );
      if (note) {
        const stackActive = this.stacks.some(
          (s) => s.id === note.stack_id && s.deleted_at === null,
        );
        if (stackActive) {
          note.deleted_at = null;
          note.undo_expires_at = null;
        }
      }
      return [];
    }

    if (sql.startsWith('SELECT n.image_key, n.image_mime FROM notes n INNER JOIN stacks s')) {
      const [imageKey] = params as [string];
      const found = this.notes.find((n) => {
        if (n.image_key !== imageKey || n.deleted_at !== null) return false;
        const st = this.stacks.find((s) => s.id === n.stack_id);
        return Boolean(st && st.deleted_at === null);
      });
      return found ? ([{ image_key: found.image_key, image_mime: found.image_mime }] as T[]) : [];
    }

    if (sql.startsWith('SELECT id, stack_id, image_key FROM notes WHERE deleted_at IS NOT NULL')) {
      const [now, limit] = params as [number, number];
      const rows = this.notes
        .filter(
          (n) =>
            n.deleted_at !== null &&
            n.undo_expires_at !== null &&
            n.undo_expires_at < now,
        )
        .slice(0, limit)
        .map(({ id, stack_id, image_key }) => ({ id, stack_id, image_key }));
      return rows as T[];
    }

    if (sql.startsWith('DELETE FROM notes WHERE id = ?1')) {
      const [id] = params as [string];
      this.notes = this.notes.filter((n) => n.id !== id);
      return [];
    }

    if (sql.startsWith('DELETE FROM stacks WHERE id = ?1')) {
      const [id] = params as [string];
      const hasNotes = this.notes.some((n) => n.stack_id === id);
      if (!hasNotes) {
        this.stacks = this.stacks.filter((s) => s.id !== id);
      }
      return [];
    }

    throw new Error(`Unhandled mock D1 SQL: ${sql}`);
  }
}

function makePngBytes(width = 64, height = 48): Uint8Array {
  const buf = new Uint8Array(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
  buf[18] = (width >>> 8) & 0xff;
  buf[19] = width & 0xff;
  buf[22] = (height >>> 8) & 0xff;
  buf[23] = height & 0xff;
  return buf;
}

function createMockFilebase() {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const deletedKeys: string[] = [];

  const client: FilebaseStorageClient = {
    async uploadObject(key, bytes, contentType) {
      objects.set(key, { bytes: new Uint8Array(bytes), contentType });
    },
    async getObject(key) {
      const obj = objects.get(key);
      if (!obj) return new Response('Not found', { status: 404 });
      const copy = new Uint8Array(obj.bytes.byteLength);
      copy.set(obj.bytes);
      return new Response(copy.buffer, {
        status: 200,
        headers: { 'Content-Type': obj.contentType },
      });
    },
    async deleteObject(key) {
      deletedKeys.push(key);
      objects.delete(key);
    },
  };

  return { client, objects, deletedKeys };
}

const TOKEN_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TOKEN_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

describe('Worker API integration (security, ownership, collisions, Filebase, fail-closed)', () => {
  it('fails closed in production when D1 binding OR TOKEN_PEPPER is missing/placeholder', async () => {
    const handler = createWorkerHandler();

    // Missing DB
    const envNoDb: WorkerEnv = { APP_ENV: 'production' };
    expect((await handler.fetch(new Request('https://mandoubem.ctjunior.com.br/api/health'), envNoDb)).status).toBe(503);
    expect((await handler.fetch(new Request('https://mandoubem.ctjunior.com.br/api/board'), envNoDb)).status).toBe(503);

    // DB present, TOKEN_PEPPER missing in production -> must still fail closed!
    const mockDb = new MockD1Database();
    const envNoPepper: WorkerEnv = {
      DB: mockDb as unknown as D1Database,
      APP_ENV: 'production',
    };
    const healthNoPepper = await handler.fetch(
      new Request('https://mandoubem.ctjunior.com.br/api/health'),
      envNoPepper,
    );
    expect(healthNoPepper.status).toBe(503);

    const postNoPepper = await handler.fetch(
      new Request('https://mandoubem.ctjunior.com.br/api/notes', {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'Content-Type': 'application/json',
          'X-MandouBem-Token': TOKEN_A,
        },
        body: JSON.stringify({
          message: 'Não deve passar sem pepper',
          placement: { kind: 'new-stack', x: 300, y: 300 },
        }),
      }),
      envNoPepper,
    );
    expect(postNoPepper.status).toBe(503);
    const errBody = (await postNoPepper.json()) as { error: string };
    expect(errBody.error).toBe('PEPPER_UNCONFIGURED');

    // Placeholder pepper in production -> must fail closed!
    const envPlaceholderPepper: WorkerEnv = {
      DB: mockDb as unknown as D1Database,
      APP_ENV: 'production',
      TOKEN_PEPPER: 'replace-with-random-64-char-hex-secret',
    };
    const boardPlaceholder = await handler.fetch(
      new Request('https://mandoubem.ctjunior.com.br/api/board'),
      envPlaceholderPepper,
    );
    expect(boardPlaceholder.status).toBe(503);
  });

  it('rejects oversized chunked multipart stream without Content-Length header (413)', async () => {
    const mockDb = new MockD1Database();
    const handler = createWorkerHandler();
    const env: WorkerEnv = {
      DB: mockDb as unknown as D1Database,
      APP_ENV: 'production',
      TOKEN_PEPPER: 'valid-production-pepper-abcdef123456',
    };

    // Stream up to 20 MiB (40 x 512 KiB chunks) WITHOUT Content-Length header (exceeds 5.25 MiB cap)
    let chunksSent = 0;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksSent >= 40) {
          controller.close();
          return;
        }
        chunksSent += 1;
        controller.enqueue(new Uint8Array(512 * 1024));
      },
    });

    const req = new Request('https://mandoubem.ctjunior.com.br/api/notes', {
      method: 'POST',
      headers: {
        Origin: 'https://mandoubem.ctjunior.com.br',
        'Content-Type': 'multipart/form-data; boundary=----MandouBemBoundary',
        'X-MandouBem-Token': TOKEN_A,
      },
      body: oversizedStream,
      // @ts-expect-error duplex is required by Node/Undici Fetch for ReadableStream bodies
      duplex: 'half',
    });

    const res = await handler.fetch(req, env);
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('PAYLOAD_TOO_LARGE');
    // Stream must have been cancelled right after crossing 5.25 MiB (+1 highWaterMark prefetch), far below 40 chunks
    expect(chunksSent).toBeLessThanOrEqual(13);
  });

  it('enforces Origin CSRF checks, method allowlist, and edge rate limiting', async () => {
    const mockDb = new MockD1Database();
    const handler = createWorkerHandler();
    const env: WorkerEnv = {
      DB: mockDb as unknown as D1Database,
      APP_ENV: 'production',
      TOKEN_PEPPER: 'test-pepper-1234567890',
    };

    const putRes = await handler.fetch(
      new Request('https://mandoubem.ctjunior.com.br/api/notes', { method: 'PUT' }),
      env,
    );
    expect(putRes.status).toBe(405);

    const csrfRes = await handler.fetch(
      new Request('https://mandoubem.ctjunior.com.br/api/notes', {
        method: 'POST',
        headers: {
          Origin: 'https://attacker.example',
          'Content-Type': 'application/json',
          'X-MandouBem-Token': TOKEN_A,
        },
        body: JSON.stringify({
          message: 'CSRF test',
          placement: { kind: 'new-stack', x: 300, y: 300 },
        }),
      }),
      env,
    );
    expect(csrfRes.status).toBe(403);

    let rateLimited = false;
    for (let i = 0; i < 17; i += 1) {
      const res = await handler.fetch(
        new Request('https://mandoubem.ctjunior.com.br/api/notes', {
          method: 'POST',
          headers: {
            Origin: 'https://mandoubem.ctjunior.com.br',
            'Content-Type': 'application/json',
            'X-MandouBem-Token': TOKEN_A,
            'CF-Connecting-IP': '203.0.113.10',
          },
          body: JSON.stringify({
            message: `Nota ${i}`,
            placement: { kind: 'new-stack', x: 300, y: 300 },
          }),
        }),
        env,
      );
      if (res.status === 429) {
        rateLimited = true;
        expect(res.headers.get('Retry-After')).toBeTruthy();
        break;
      }
    }
    expect(rateLimited).toBe(true);
  });

  it('prevents overlapping active stacks under simultaneous create/create and simultaneous undo/create races without deleting committed state', async () => {
    const mockDb = new MockD1Database();
    mockDb.precheckDelayMs = 15; // Forces both concurrent requests to pass precheck before either commits!
    let now = 1_700_000_000_000;
    const handler = createWorkerHandler({ now: () => now });
    const env: WorkerEnv = {
      DB: mockDb as unknown as D1Database,
      APP_ENV: 'production',
      TOKEN_PEPPER: 'race-test-pepper-1234567890',
    };

    // Race 1: Simultaneous create vs create at colliding coordinates (300, 300) and (310, 305)
    const [r1, r2] = await Promise.all([
      handler.fetch(
        new Request('https://mandoubem.ctjunior.com.br/api/notes', {
          method: 'POST',
          headers: {
            Origin: 'https://mandoubem.ctjunior.com.br',
            'Content-Type': 'application/json',
            'X-MandouBem-Token': TOKEN_A,
          },
          body: JSON.stringify({
            message: 'Corrida A',
            placement: { kind: 'new-stack', x: 300, y: 300 },
          }),
        }),
        env,
      ),
      handler.fetch(
        new Request('https://mandoubem.ctjunior.com.br/api/notes', {
          method: 'POST',
          headers: {
            Origin: 'https://mandoubem.ctjunior.com.br',
            'Content-Type': 'application/json',
            'X-MandouBem-Token': TOKEN_B,
          },
          body: JSON.stringify({
            message: 'Corrida B',
            placement: { kind: 'new-stack', x: 310, y: 305 },
          }),
        }),
        env,
      ),
    ]);

    const createStatuses = [r1.status, r2.status].sort();
    expect(createStatuses).toEqual([201, 409]);

    const activeAfterCreate = mockDb.stacks.filter((s) => s.deleted_at === null);
    expect(activeAfterCreate).toHaveLength(1);
    const activeNotesAfterCreate = mockDb.notes.filter((n) => n.deleted_at === null);
    expect(activeNotesAfterCreate).toHaveLength(1);

    // Winner deletes their note -> now stack is soft-deleted
    const winnerRes = r1.status === 201 ? r1 : r2;
    const winnerToken = r1.status === 201 ? TOKEN_A : TOKEN_B;
    const challengerToken = r1.status === 201 ? TOKEN_B : TOKEN_A;
    const winnerPayload = (await winnerRes.json()) as { note: { id: string } };

    const delRes = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br/api/notes/${winnerPayload.note.id}`, {
        method: 'DELETE',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'X-MandouBem-Token': winnerToken,
        },
      }),
      env,
    );
    expect(delRes.status).toBe(200);

    // Race 2: Simultaneous undo of deleted stack vs new-stack create at colliding spot!
    now += 1000;
    const [undoRes, newCreateRes] = await Promise.all([
      handler.fetch(
        new Request(
          `https://mandoubem.ctjunior.com.br/api/notes/${winnerPayload.note.id}/undo`,
          {
            method: 'POST',
            headers: {
              Origin: 'https://mandoubem.ctjunior.com.br',
              'X-MandouBem-Token': winnerToken,
            },
          },
        ),
        env,
      ),
      handler.fetch(
        new Request('https://mandoubem.ctjunior.com.br/api/notes', {
          method: 'POST',
          headers: {
            Origin: 'https://mandoubem.ctjunior.com.br',
            'Content-Type': 'application/json',
            'X-MandouBem-Token': challengerToken,
          },
          body: JSON.stringify({
            message: 'Nova pilha concorrente ao undo',
            placement: { kind: 'new-stack', x: 305, y: 300 },
          }),
        }),
        env,
      ),
    ]);

    // Strictly ONE succeeds (either undo=200 + create=409 OR undo=409 + create=201)
    const race2Statuses = [undoRes.status, newCreateRes.status];
    expect(
      (race2Statuses[0] === 200 && race2Statuses[1] === 409) ||
        (race2Statuses[0] === 409 && race2Statuses[1] === 201),
    ).toBe(true);

    // Invariant: NEVER two overlapping active stacks, and exactly 1 active stack + 1 active note remain
    const finalActiveStacks = mockDb.stacks.filter((s) => s.deleted_at === null);
    expect(finalActiveStacks).toHaveLength(1);
    for (let i = 0; i < finalActiveStacks.length; i += 1) {
      for (let j = i + 1; j < finalActiveStacks.length; j += 1) {
        const a = finalActiveStacks[i];
        const b = finalActiveStacks[j];
        if (a && b) {
          expect(doStacksCollide(a, b)).toBe(false);
        }
      }
    }
    const finalActiveNotes = mockDb.notes.filter((n) => n.deleted_at === null);
    expect(finalActiveNotes).toHaveLength(1);
  });

  it('enforces ownership on delete/undo, never leaks hashes, removes empty stack, and revalidates collision on undo', async () => {
    const mockDb = new MockD1Database();
    let now = 1_700_000_000_000;
    const handler = createWorkerHandler({ now: () => now });
    const env: WorkerEnv = {
      DB: mockDb as unknown as D1Database,
      APP_ENV: 'production',
      TOKEN_PEPPER: 'secret-pepper-xyz-123456',
      ADMIN_SECRET: 'super-secret-admin-key-2026',
    };

    const createRes = await handler.fetch(
      new Request('https://mandoubem.ctjunior.com.br/api/notes', {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'Content-Type': 'application/json',
          'X-MandouBem-Token': TOKEN_A,
        },
        body: JSON.stringify({
          message: 'Mandou bem na entrega!',
          placement: { kind: 'new-stack', x: 250, y: 250 },
        }),
      }),
      env,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      stack: { id: string };
      note: { id: string; isOwned: boolean };
    };
    expect(created.note.isOwned).toBe(true);

    const collisionRes = await handler.fetch(
      new Request('https://mandoubem.ctjunior.com.br/api/notes', {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'Content-Type': 'application/json',
          'X-MandouBem-Token': TOKEN_B,
        },
        body: JSON.stringify({
          message: 'Tentando sobrepor',
          placement: { kind: 'new-stack', x: 260, y: 255 },
        }),
      }),
      env,
    );
    expect(collisionRes.status).toBe(409);

    const boardForB = await handler.fetch(
      new Request('https://mandoubem.ctjunior.com.br/api/board', {
        headers: { 'X-MandouBem-Token': TOKEN_B },
      }),
      env,
    );
    const boardText = await boardForB.text();
    expect(boardText).not.toContain('owner_token_hash');
    const boardJson = JSON.parse(boardText) as {
      stacks: Array<{ notes: Array<{ isOwned: boolean }> }>;
    };
    expect(boardJson.stacks[0]?.notes[0]?.isOwned).toBe(false);

    const forbiddenDelete = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br/api/notes/${created.note.id}`, {
        method: 'DELETE',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'X-MandouBem-Token': TOKEN_B,
        },
      }),
      env,
    );
    expect(forbiddenDelete.status).toBe(403);

    const deleteRes = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br/api/notes/${created.note.id}`, {
        method: 'DELETE',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'X-MandouBem-Token': TOKEN_A,
        },
      }),
      env,
    );
    expect(deleteRes.status).toBe(200);
    const deletedJson = (await deleteRes.json()) as { stackRemoved: boolean };
    expect(deletedJson.stackRemoved).toBe(true);

    const forbiddenUndo = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br/api/notes/${created.note.id}/undo`, {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'X-MandouBem-Token': TOKEN_B,
        },
      }),
      env,
    );
    expect(forbiddenUndo.status).toBe(403);

    now += 2000;
    const undoRes = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br/api/notes/${created.note.id}/undo`, {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'X-MandouBem-Token': TOKEN_A,
        },
      }),
      env,
    );
    expect(undoRes.status).toBe(200);

    await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br/api/notes/${created.note.id}`, {
        method: 'DELETE',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'X-MandouBem-Token': TOKEN_A,
        },
      }),
      env,
    );

    const occupyRes = await handler.fetch(
      new Request('https://mandoubem.ctjunior.com.br/api/notes', {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'Content-Type': 'application/json',
          'X-MandouBem-Token': TOKEN_B,
        },
        body: JSON.stringify({
          message: 'Ocupando o espaço',
          placement: { kind: 'new-stack', x: 250, y: 250 },
        }),
      }),
      env,
    );
    expect(occupyRes.status).toBe(201);

    const conflictUndo = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br/api/notes/${created.note.id}/undo`, {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'X-MandouBem-Token': TOKEN_A,
        },
      }),
      env,
    );
    expect(conflictUndo.status).toBe(409);
  });

  it('uploads safe raster image to Filebase, proxies with no-store, revokes on delete, and compensates on DB failure', async () => {
    const mockDb = new MockD1Database();
    const mockFb = createMockFilebase();
    const handler = createWorkerHandler({
      createStorageClient: () => mockFb.client,
    });
    const env: WorkerEnv = {
      DB: mockDb as unknown as D1Database,
      APP_ENV: 'production',
      FILEBASE_ENDPOINT: 'https://s3.filebase.com',
      FILEBASE_REGION: 'us-east-1',
      FILEBASE_BUCKET: 'mandou-bem-private',
      FILEBASE_ACCESS_KEY_ID: 'AKIATEST123456',
      FILEBASE_SECRET_ACCESS_KEY: 'SECRETTEST123456',
      TOKEN_PEPPER: 'test-pepper-media-123456',
    };

    const form = new FormData();
    form.append('message', 'Foto da equipe!');
    form.append('placement', JSON.stringify({ kind: 'new-stack', x: 400, y: 300 }));
    const pngBytes = makePngBytes(120, 80);
    const pngCopy = new Uint8Array(pngBytes.byteLength);
    pngCopy.set(pngBytes);
    form.append('image', new File([pngCopy.buffer], 'team.png', { type: 'image/png' }));

    const createRes = await handler.fetch(
      new Request('https://mandoubem.ctjunior.com.br/api/notes', {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'X-MandouBem-Token': TOKEN_A,
        },
        body: form,
      }),
      env,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      note: { id: string; imageUrl: string | null };
    };
    expect(created.note.imageUrl).toMatch(/^\/api\/images\/[0-9a-f-]+\.png$/);

    const imgRes = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br${created.note.imageUrl}`),
      env,
    );
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get('Cache-Control')).toBe('private, no-store');
    expect(imgRes.headers.get('X-Content-Type-Options')).toBe('nosniff');

    await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br/api/notes/${created.note.id}`, {
        method: 'DELETE',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'X-MandouBem-Token': TOKEN_A,
        },
      }),
      env,
    );
    const revokedImg = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br${created.note.imageUrl}`),
      env,
    );
    expect(revokedImg.status).toBe(404);

    mockDb.failNextNoteInsert = true;
    const form2 = new FormData();
    form2.append('message', 'Deve compensar órfão');
    form2.append('placement', JSON.stringify({ kind: 'new-stack', x: 750, y: 300 }));
    const pngCopy2 = new Uint8Array(pngBytes.byteLength);
    pngCopy2.set(pngBytes);
    form2.append('image', new File([pngCopy2.buffer], 'orphan.png', { type: 'image/png' }));

    const failRes = await handler.fetch(
      new Request('https://mandoubem.ctjunior.com.br/api/notes', {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'X-MandouBem-Token': TOKEN_A,
        },
        body: form2,
      }),
      env,
    );
    expect(failRes.status).toBe(500);
    expect(mockFb.deletedKeys.length).toBe(1);
  });

  it('supports authored note move (single move, multi-stack detach, merge with empty-stack cleanup), blocks strangers, preserves image, and handles move/create race atomically', async () => {
    const mockDb = new MockD1Database();
    const mockFb = createMockFilebase();
    const handler = createWorkerHandler({
      createStorageClient: () => mockFb.client,
    });
    const env: WorkerEnv = {
      DB: mockDb as unknown as D1Database,
      APP_ENV: 'production',
      FILEBASE_ENDPOINT: 'https://s3.filebase.com',
      FILEBASE_REGION: 'us-east-1',
      FILEBASE_BUCKET: 'mandou-bem-private',
      FILEBASE_ACCESS_KEY_ID: 'AKIATEST123456',
      FILEBASE_SECRET_ACCESS_KEY: 'SECRETTEST123456',
      TOKEN_PEPPER: 'move-test-pepper-1234567890',
    };

    // Author A creates a note with an image at (220, 220)
    const form = new FormData();
    form.append('message', 'Nota autoral com imagem');
    form.append('placement', JSON.stringify({ kind: 'new-stack', x: 220, y: 220 }));
    const png = makePngBytes(80, 60);
    const pngCopy = new Uint8Array(png.byteLength);
    pngCopy.set(png);
    form.append('image', new File([pngCopy.buffer], 'pic.png', { type: 'image/png' }));

    const resA = await handler.fetch(
      new Request('https://mandoubem.ctjunior.com.br/api/notes', {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'X-MandouBem-Token': TOKEN_A,
        },
        body: form,
      }),
      env,
    );
    expect(resA.status).toBe(201);
    const createdA = (await resA.json()) as {
      stack: { id: string };
      note: { id: string; imageUrl: string };
    };

    // Author B creates a note at (600, 220)
    const resB = await handler.fetch(
      new Request('https://mandoubem.ctjunior.com.br/api/notes', {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'Content-Type': 'application/json',
          'X-MandouBem-Token': TOKEN_B,
        },
        body: JSON.stringify({
          message: 'Nota de B',
          placement: { kind: 'new-stack', x: 600, y: 220 },
        }),
      }),
      env,
    );
    expect(resB.status).toBe(201);
    const createdB = (await resB.json()) as { stack: { id: string }; note: { id: string } };

    // Stranger B cannot move Author A's note (403)
    const forbiddenMove = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br/api/notes/${createdA.note.id}/move`, {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'Content-Type': 'application/json',
          'X-MandouBem-Token': TOKEN_B,
        },
        body: JSON.stringify({ placement: { kind: 'new-stack', x: 400, y: 400 } }),
      }),
      env,
    );
    expect(forbiddenMove.status).toBe(403);

    // Self-stack rejected (400)
    const selfStack = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br/api/notes/${createdA.note.id}/move`, {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'Content-Type': 'application/json',
          'X-MandouBem-Token': TOKEN_A,
        },
        body: JSON.stringify({
          placement: {
            kind: 'merge-stack',
            stackId: createdA.stack.id,
            targetZone: 'pin',
          },
        }),
      }),
      env,
    );
    expect(selfStack.status).toBe(400);

    // Same-spot no-op rejected (400)
    const noopMove = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br/api/notes/${createdA.note.id}/move`, {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'Content-Type': 'application/json',
          'X-MandouBem-Token': TOKEN_A,
        },
        body: JSON.stringify({ placement: { kind: 'new-stack', x: 220, y: 220 } }),
      }),
      env,
    );
    expect(noopMove.status).toBe(400);

    // Author A moves single-note stack to new vacant spot (280, 380) — image preserved
    const moveSingle = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br/api/notes/${createdA.note.id}/move`, {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'Content-Type': 'application/json',
          'X-MandouBem-Token': TOKEN_A,
        },
        body: JSON.stringify({ placement: { kind: 'new-stack', x: 280, y: 380 } }),
      }),
      env,
    );
    expect(moveSingle.status).toBe(200);
    const movedSingleJson = (await moveSingle.json()) as {
      movedNote: { id: string; imageUrl: string; isOwned: boolean };
      targetStack: { id: string; x: number; y: number };
    };
    expect(movedSingleJson.targetStack.x).toBe(280);
    expect(movedSingleJson.targetStack.y).toBe(380);
    expect(movedSingleJson.movedNote.imageUrl).toBe(createdA.note.imageUrl);
    expect(movedSingleJson.movedNote.isOwned).toBe(true);

    // Author A merges own note onto B's stack -> A's empty stack cleaned up!
    const mergeToB = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br/api/notes/${createdA.note.id}/move`, {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'Content-Type': 'application/json',
          'X-MandouBem-Token': TOKEN_A,
        },
        body: JSON.stringify({
          placement: {
            kind: 'merge-stack',
            stackId: createdB.stack.id,
            targetZone: 'pin',
          },
        }),
      }),
      env,
    );
    expect(mergeToB.status).toBe(200);
    const mergedJson = (await mergeToB.json()) as {
      sourceStack: null;
      targetStack: { id: string; count: number };
    };
    expect(mergedJson.sourceStack).toBeNull();
    expect(mergedJson.targetStack.count).toBe(2);

    // Author A detaches own note from multi-note stack B into vacant spot (820, 420)
    const detachRes = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br/api/notes/${createdA.note.id}/move`, {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'Content-Type': 'application/json',
          'X-MandouBem-Token': TOKEN_A,
        },
        body: JSON.stringify({ placement: { kind: 'new-stack', x: 820, y: 420 } }),
      }),
      env,
    );
    expect(detachRes.status).toBe(200);
    const detachedJson = (await detachRes.json()) as {
      sourceStack: { id: string; count: number };
      targetStack: { id: string; x: number; y: number; count: number };
      movedNote: { id: string; imageUrl: string };
    };
    expect(detachedJson.sourceStack.count).toBe(1);
    expect(detachedJson.targetStack.count).toBe(1);
    expect(detachedJson.targetStack.x).toBe(820);
    expect(detachedJson.movedNote.imageUrl).toBe(createdA.note.imageUrl);

    // Image still serves cleanly after all moves & zero note duplication
    const imgCheck = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br${createdA.note.imageUrl}`),
      env,
    );
    expect(imgCheck.status).toBe(200);
    expect(mockDb.notes.filter((n) => n.deleted_at === null)).toHaveLength(2);

    // Simultaneous race: Author A moves to (420, 420) while Author B creates at (425, 420)
    mockDb.precheckDelayMs = 15;
    const [raceMove, raceCreate] = await Promise.all([
      handler.fetch(
        new Request(`https://mandoubem.ctjunior.com.br/api/notes/${createdA.note.id}/move`, {
          method: 'POST',
          headers: {
            Origin: 'https://mandoubem.ctjunior.com.br',
            'Content-Type': 'application/json',
            'X-MandouBem-Token': TOKEN_A,
          },
          body: JSON.stringify({ placement: { kind: 'new-stack', x: 420, y: 420 } }),
        }),
        env,
      ),
      handler.fetch(
        new Request('https://mandoubem.ctjunior.com.br/api/notes', {
          method: 'POST',
          headers: {
            Origin: 'https://mandoubem.ctjunior.com.br',
            'Content-Type': 'application/json',
            'X-MandouBem-Token': TOKEN_B,
          },
          body: JSON.stringify({
            message: 'Corrida com move',
            placement: { kind: 'new-stack', x: 425, y: 420 },
          }),
        }),
        env,
      ),
    ]);

    expect(
      (raceMove.status === 200 && raceCreate.status === 409) ||
        (raceMove.status === 409 && raceCreate.status === 201),
    ).toBe(true);

    // Zero overlapping active stacks
    const activeStacks = mockDb.stacks.filter((s) => s.deleted_at === null);
    for (let i = 0; i < activeStacks.length; i += 1) {
      for (let j = i + 1; j < activeStacks.length; j += 1) {
        const a = activeStacks[i];
        const b = activeStacks[j];
        if (a && b) {
          expect(doStacksCollide(a, b)).toBe(false);
        }
      }
    }
  });

  it('edits owned notes via PATCH /api/notes/:id preserving per-word runs and blocking non-owners', async () => {
    const mockDb = new MockD1Database();
    const handler = createWorkerHandler();
    const env: WorkerEnv = {
      DB: mockDb as unknown as D1Database,
      APP_ENV: 'production',
      TOKEN_PEPPER: 'edit-test-pepper-1234567890',
    };

    const createRes = await handler.fetch(
      new Request('https://mandoubem.ctjunior.com.br/api/notes', {
        method: 'POST',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'Content-Type': 'application/json',
          'X-MandouBem-Token': TOKEN_A,
        },
        body: JSON.stringify({
          message: 'Texto original',
          placement: { kind: 'new-stack', x: 300, y: 280 },
        }),
      }),
      env,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { note: { id: string } };

    // Non-owner cannot edit
    const forbiddenRes = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br/api/notes/${created.note.id}`, {
        method: 'PATCH',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'Content-Type': 'application/json',
          'X-MandouBem-Token': TOKEN_B,
        },
        body: JSON.stringify({ message: 'Tentativa invasora' }),
      }),
      env,
    );
    expect(forbiddenRes.status).toBe(403);

    // Owner updates message and per-word formatting runs
    const editRes = await handler.fetch(
      new Request(`https://mandoubem.ctjunior.com.br/api/notes/${created.note.id}`, {
        method: 'PATCH',
        headers: {
          Origin: 'https://mandoubem.ctjunior.com.br',
          'Content-Type': 'application/json',
          'X-MandouBem-Token': TOKEN_A,
        },
        body: JSON.stringify({
          message: 'Mandou BEM!',
          style: {
            bold: false,
            italic: false,
            underline: false,
            color: 'ink',
            size: 'md',
            align: 'center',
            runs: [
              { text: 'Mandou ' },
              { text: 'BEM!', bold: true, color: 'orange', size: 'lg' },
            ],
          },
        }),
      }),
      env,
    );
    expect(editRes.status).toBe(200);
    const updated = (await editRes.json()) as {
      note: { message: string; style?: { align: string; runs?: Array<{ text: string; color?: string; size?: string }> } };
    };
    expect(updated.note.message).toBe('Mandou BEM!');
    expect(updated.note.style?.align).toBe('center');
    expect(updated.note.style?.runs).toEqual([
      { text: 'Mandou ' },
      { text: 'BEM!', bold: true, color: 'orange', size: 'lg' },
    ]);
  });
});
