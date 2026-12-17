import type { D1Database } from '@cloudflare/workers-types';

export interface RateLimitPolicy {
  action: string;
  limit: number;
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export const RATE_LIMIT_POLICIES = {
  readBoard: { action: 'read_board', limit: 120, windowMs: 60_000 },
  readImage: { action: 'read_image', limit: 180, windowMs: 60_000 },
  createNote: { action: 'create_note', limit: 15, windowMs: 5 * 60_000 },
  moveNote: { action: 'move_note', limit: 30, windowMs: 5 * 60_000 },
  deleteNote: { action: 'delete_note', limit: 30, windowMs: 5 * 60_000 },
  undoNote: { action: 'undo_note', limit: 30, windowMs: 5 * 60_000 },
} as const satisfies Record<string, RateLimitPolicy>;

/**
 * Rate limiter atômico na borda usando D1 SQLite.
 */
export async function checkRateLimit(
  db: D1Database,
  clientHash: string,
  policy: RateLimitPolicy,
  now = Date.now(),
): Promise<RateLimitResult> {
  const bucketKey = `${policy.action}:${clientHash}`;
  const nextResetAt = now + policy.windowMs;

  const row = await db
    .prepare(
      `INSERT INTO rate_limits (bucket_key, count, reset_at)
       VALUES (?1, 1, ?2)
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = CASE WHEN reset_at <= ?3 THEN 1 ELSE count + 1 END,
         reset_at = CASE WHEN reset_at <= ?3 THEN ?2 ELSE reset_at END
       RETURNING count, reset_at`,
    )
    .bind(bucketKey, nextResetAt, now)
    .first<{ count: number; reset_at: number }>();

  const count = row?.count ?? 1;
  const resetAt = row?.reset_at ?? nextResetAt;
  const allowed = count <= policy.limit;
  const remaining = Math.max(0, policy.limit - count);
  const retryAfterSec = allowed ? 0 : Math.max(1, Math.ceil((resetAt - now) / 1000));

  return { allowed, remaining, retryAfterSec };
}
