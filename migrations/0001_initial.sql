-- Mandou Bem — Schema D1 (SQLite)
-- Pilhas de recados (stacks), recados (notes) e rate limiting na borda (rate_limits).
-- Nenhuma nota de exemplo/ilustrativa é inserida em produção.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS stacks (
  id TEXT PRIMARY KEY,
  x INTEGER NOT NULL,
  y INTEGER NOT NULL,
  pin_color TEXT NOT NULL,
  rotation REAL NOT NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER DEFAULT NULL
);

CREATE INDEX IF NOT EXISTS idx_stacks_active_created
  ON stacks (deleted_at, created_at);

-- Defesa em profundidade no SQLite: impede qualquer inserção ou restauração
-- de duas pilhas ativas com colisão (< 176 unidades lógicas: NOTE_W 160 + CLEARANCE 16).
CREATE TRIGGER IF NOT EXISTS trg_stacks_no_overlap_insert
BEFORE INSERT ON stacks
WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM stacks
      WHERE deleted_at IS NULL
        AND ABS(x - NEW.x) < 176
        AND ABS(y - NEW.y) < 176
    )
    THEN RAISE(ABORT, 'STACK_POSITION_COLLISION')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_stacks_no_overlap_restore
BEFORE UPDATE OF deleted_at, x, y ON stacks
WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM stacks
      WHERE id != NEW.id
        AND deleted_at IS NULL
        AND ABS(x - NEW.x) < 176
        AND ABS(y - NEW.y) < 176
    )
    THEN RAISE(ABORT, 'STACK_POSITION_COLLISION')
  END;
END;

CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  stack_id TEXT NOT NULL REFERENCES stacks(id) ON DELETE CASCADE,
  message TEXT NOT NULL,
  style_json TEXT DEFAULT NULL,
  image_key TEXT DEFAULT NULL,
  image_mime TEXT DEFAULT NULL,
  owner_token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER DEFAULT NULL,
  undo_expires_at INTEGER DEFAULT NULL
);

CREATE INDEX IF NOT EXISTS idx_notes_stack_active
  ON notes (stack_id, deleted_at, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notes_image_key
  ON notes (image_key)
  WHERE image_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_notes_undo_expiry
  ON notes (undo_expires_at)
  WHERE deleted_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_reset
  ON rate_limits (reset_at);
