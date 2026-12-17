-- Sincroniza os triggers de colisão do D1 com o tamanho canônico atual dos post-its
-- (NOTE_W 136 + STACK_CLEARANCE 14 = 150 unidades lógicas).
-- A coluna `style_json` já foi criada em 0001_initial.sql.

DROP TRIGGER IF EXISTS trg_stacks_no_overlap_insert;
DROP TRIGGER IF EXISTS trg_stacks_no_overlap_restore;

CREATE TRIGGER trg_stacks_no_overlap_insert
BEFORE INSERT ON stacks
WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM stacks
      WHERE deleted_at IS NULL
        AND ABS(x - NEW.x) < 150
        AND ABS(y - NEW.y) < 150
    )
    THEN RAISE(ABORT, 'STACK_POSITION_COLLISION')
  END;
END;

CREATE TRIGGER trg_stacks_no_overlap_restore
BEFORE UPDATE OF deleted_at, x, y ON stacks
WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM stacks
      WHERE id != NEW.id
        AND deleted_at IS NULL
        AND ABS(x - NEW.x) < 150
        AND ABS(y - NEW.y) < 150
    )
    THEN RAISE(ABORT, 'STACK_POSITION_COLLISION')
  END;
END;
