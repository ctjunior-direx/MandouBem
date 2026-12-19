import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import {
  NOTE_H,
  NOTE_W,
  pickNoteRotation,
  pickPinColor,
  STACK_CLEARANCE,
  validateNewStackPosition,
} from '../src/shared/board-geometry';
import {
  parseNoteStyleJson,
  serializeNoteStyle,
} from '../src/shared/text-rules';
import type {
  CreateNotePlacement,
  MoveNoteResponseDTO,
  MoveStackResponseDTO,
  NoteDTO,
  NotePlacement,
  NoteStyle,
  PinColor,
  StackDTO,
} from '../src/shared/types';
import { constantTimeEqual, generateId } from './crypto';
import { objectKeyToPublicFilename } from './filebase';

export const DEFAULT_UNDO_WINDOW_MS = 20_000;
export const MAX_BOARD_LIMIT = 200;

const MIN_COLLISION_DX = NOTE_W + STACK_CLEARANCE; // 176
const MIN_COLLISION_DY = NOTE_H + STACK_CLEARANCE; // 176

export class RepositoryError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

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

function toNoteDTO(row: NoteRow, requesterOwnerHash: string | null): NoteDTO {
  const isOwned =
    requesterOwnerHash !== null &&
    constantTimeEqual(row.owner_token_hash, requesterOwnerHash);

  return {
    id: row.id,
    stackId: row.stack_id,
    message: row.message,
    style: parseNoteStyleJson(row.style_json, row.message),
    imageUrl: row.image_key
      ? `/api/images/${objectKeyToPublicFilename(row.image_key)}`
      : null,
    createdAt: row.created_at,
    isOwned,
  };
}

function toStackDTO(
  stackRow: StackRow,
  noteRows: NoteRow[],
  requesterOwnerHash: string | null,
): StackDTO {
  const notes = noteRows.map((n) => toNoteDTO(n, requesterOwnerHash));
  return {
    id: stackRow.id,
    x: stackRow.x,
    y: stackRow.y,
    pinColor: stackRow.pin_color as PinColor,
    rotation: stackRow.rotation,
    createdAt: stackRow.created_at,
    count: notes.length,
    notes,
  };
}

export async function listActiveStacks(
  db: D1Database,
  requesterOwnerHash: string | null,
  limit = MAX_BOARD_LIMIT,
  offset = 0,
): Promise<{
  stacks: StackDTO[];
  totalStacks: number;
  totalNotes: number;
  hasMore: boolean;
}> {
  const boundedLimit = Math.max(1, Math.min(MAX_BOARD_LIMIT, Math.trunc(limit)));
  const boundedOffset = Math.max(0, Math.trunc(offset));

  const countRow = await db
    .prepare(`SELECT COUNT(*) as total FROM stacks WHERE deleted_at IS NULL`)
    .first<{ total: number }>();
  const totalStacks = countRow?.total ?? 0;

  const noteCountRow = await db
    .prepare(
      `SELECT COUNT(*) as total
       FROM notes n
       INNER JOIN stacks s ON s.id = n.stack_id
       WHERE n.deleted_at IS NULL AND s.deleted_at IS NULL`,
    )
    .first<{ total: number }>();
  const totalNotes = noteCountRow?.total ?? 0;

  const stackResult = await db
    .prepare(
      `SELECT id, x, y, pin_color, rotation, created_at, deleted_at
       FROM stacks
       WHERE deleted_at IS NULL
       ORDER BY created_at ASC, id ASC
       LIMIT ?1 OFFSET ?2`,
    )
    .bind(boundedLimit, boundedOffset)
    .all<StackRow>();

  const stackRows = stackResult.results ?? [];
  if (stackRows.length === 0) {
    return {
      stacks: [],
      totalStacks,
      totalNotes,
      hasMore: boundedOffset + stackRows.length < totalStacks,
    };
  }

  const stackIds = stackRows.map((s) => s.id);
  const placeholders = stackIds.map((_, idx) => `?${idx + 1}`).join(', ');
  const notesResult = await db
    .prepare(
      `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
       FROM notes
       WHERE deleted_at IS NULL AND stack_id IN (${placeholders})
       ORDER BY created_at DESC, id DESC`,
    )
    .bind(...stackIds)
    .all<NoteRow>();

  const notesByStack = new Map<string, NoteRow[]>();
  for (const note of notesResult.results ?? []) {
    const existing = notesByStack.get(note.stack_id);
    if (existing) {
      existing.push(note);
    } else {
      notesByStack.set(note.stack_id, [note]);
    }
  }

  const stacks: StackDTO[] = [];
  for (const sRow of stackRows) {
    const sNotes = notesByStack.get(sRow.id) ?? [];
    if (sNotes.length > 0) {
      stacks.push(toStackDTO(sRow, sNotes, requesterOwnerHash));
    }
  }

  return {
    stacks,
    totalStacks,
    totalNotes,
    hasMore: boundedOffset + stackRows.length < totalStacks,
  };
}

async function getActiveStackGeometries(
  db: D1Database,
): Promise<Array<{ id: string; x: number; y: number; created_at: number }>> {
  const result = await db
    .prepare(
      `SELECT id, x, y, created_at
       FROM stacks
       WHERE deleted_at IS NULL`,
    )
    .all<{ id: string; x: number; y: number; created_at: number }>();
  return result.results ?? [];
}

/**
 * Valida posicionamento/pilha alvo ANTES de qualquer upload para o Filebase,
 * evitando criação de objetos órfãos quando o alvo já está inválido.
 */
export async function prevalidatePlacement(
  db: D1Database,
  placement: CreateNotePlacement,
): Promise<void> {
  if (placement.kind === 'new-stack') {
    const active = await getActiveStackGeometries(db);
    const check = validateNewStackPosition(placement.x, placement.y, active);
    if (!check.ok) {
      if (check.reason === 'OUT_OF_BOUNDS') {
        throw new RepositoryError(
          'OUT_OF_BOUNDS',
          400,
          'Posição fora das margens válidas da cortiça.',
        );
      }
      throw new RepositoryError(
        'POSITION_COLLISION',
        409,
        'Já existe uma pilha ocupando esse espaço. Escolha um espaço livre ou aponte para o alfinete/borda.',
      );
    }
    return;
  }

  const target = await db
    .prepare(`SELECT id FROM stacks WHERE id = ?1 AND deleted_at IS NULL`)
    .bind(placement.stackId)
    .first<{ id: string }>();

  if (!target) {
    throw new RepositoryError(
      'STACK_NOT_FOUND',
      404,
      'A pilha de destino não existe mais no mural.',
    );
  }
}

export interface CreateNoteInput {
  message: string;
  style?: NoteStyle | undefined;
  placement: CreateNotePlacement;
  ownerTokenHash: string;
  imageKey: string | null;
  imageMime: string | null;
  now?: number;
}

/**
 * Cria recado (nova pilha ou empilhamento) de forma atomicamente consistente no SQLite/D1:
 * o predicado de não-colisão (WHERE NOT EXISTS) ou existência da pilha alvo (WHERE EXISTS)
 * executa dentro da própria transação db.batch, impossibilitando duas pilhas sobrepostas
 * simultâneas sem nunca remover ou corromper estado já confirmado por outro usuário.
 */
export async function createNote(
  db: D1Database,
  input: CreateNoteInput,
): Promise<{ stack: StackDTO; note: NoteDTO }> {
  const now = input.now ?? Date.now();
  const noteId = generateId();
  const styleJson = serializeNoteStyle(input.style, input.message);

  if (input.placement.kind === 'new-stack') {
    const boundsCheck = validateNewStackPosition(input.placement.x, input.placement.y, []);
    if (!boundsCheck.ok) {
      throw new RepositoryError(
        'OUT_OF_BOUNDS',
        400,
        'Posição fora das margens válidas da cortiça.',
      );
    }

    const stackId = generateId();
    const pinColor = pickPinColor(stackId);
    const rotation = pickNoteRotation(stackId);

    // Transação atômica SQLite: só insere stack se não houver NENHUMA pilha ativa colidente,
    // e só insere note se a stack acabou de ser criada dentro da mesma transação.
    await db.batch([
      db
        .prepare(
          `INSERT INTO stacks (id, x, y, pin_color, rotation, created_at, deleted_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, NULL
           WHERE NOT EXISTS (
             SELECT 1 FROM stacks
             WHERE deleted_at IS NULL
               AND ABS(x - ?2) < ?7
               AND ABS(y - ?3) < ?8
           )`,
        )
        .bind(
          stackId,
          boundsCheck.x,
          boundsCheck.y,
          pinColor,
          rotation,
          now,
          MIN_COLLISION_DX,
          MIN_COLLISION_DY,
        ),
      db
        .prepare(
          `INSERT INTO notes (id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, NULL
           WHERE EXISTS (
             SELECT 1 FROM stacks WHERE id = ?2 AND deleted_at IS NULL
           )`,
        )
        .bind(
          noteId,
          stackId,
          input.message,
          styleJson,
          input.imageKey,
          input.imageMime,
          input.ownerTokenHash,
          now,
        ),
    ]);

    const committedNote = await db
      .prepare(
        `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
         FROM notes
         WHERE id = ?1 AND deleted_at IS NULL`,
      )
      .bind(noteId)
      .first<NoteRow>();

    if (!committedNote) {
      throw new RepositoryError(
        'POSITION_COLLISION',
        409,
        'Esse espaço acabou de ser ocupado. Escolha outro espaço livre ou empilhe em um alfinete.',
      );
    }

    const noteDTO = toNoteDTO(committedNote, input.ownerTokenHash);
    const stackDTO: StackDTO = {
      id: stackId,
      x: boundsCheck.x,
      y: boundsCheck.y,
      pinColor,
      rotation,
      createdAt: now,
      count: 1,
      notes: [noteDTO],
    };

    return { stack: stackDTO, note: noteDTO };
  }

  // Merge atômico em pilha existente: só insere se a pilha continuar ativa dentro do lock SQLite
  await db
    .prepare(
      `INSERT INTO notes (id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, NULL
       WHERE EXISTS (
         SELECT 1 FROM stacks WHERE id = ?2 AND deleted_at IS NULL
       )`,
    )
    .bind(
      noteId,
      input.placement.stackId,
      input.message,
      styleJson,
      input.imageKey,
      input.imageMime,
      input.ownerTokenHash,
      now,
    )
    .run();

  const targetStack = await db
    .prepare(
      `SELECT id, x, y, pin_color, rotation, created_at, deleted_at
       FROM stacks
       WHERE id = ?1 AND deleted_at IS NULL`,
    )
    .bind(input.placement.stackId)
    .first<StackRow>();

  if (!targetStack) {
    throw new RepositoryError(
      'STACK_NOT_FOUND',
      404,
      'A pilha de destino não existe mais no mural.',
    );
  }

  const updatedNotesResult = await db
    .prepare(
      `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
       FROM notes
       WHERE stack_id = ?1 AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC`,
    )
    .bind(targetStack.id)
    .all<NoteRow>();

  const updatedNotes = updatedNotesResult.results ?? [];
  const createdNoteRow = updatedNotes.find((n) => n.id === noteId);
  if (!createdNoteRow) {
    throw new RepositoryError(
      'STACK_NOT_FOUND',
      404,
      'A pilha de destino foi removida antes do envio ser concluído.',
    );
  }

  const stackDTO = toStackDTO(targetStack, updatedNotes, input.ownerTokenHash);
  const createdNote = toNoteDTO(createdNoteRow, input.ownerTokenHash);

  return { stack: stackDTO, note: createdNote };
}

/**
 * Reposiciona um recado autoral existente de forma atomicamente consistente no SQLite/D1:
 * - Valida autoria (ou admin server-side); nunca duplica nota, perde imagem nem altera autoria.
 * - Para pilha única movida para espaço livre: reposiciona a pilha atomicamente (WHERE NOT EXISTS colisão,
 *   garantindo que continua com 1 único recado ativo).
 * - Para recado de pilha múltipla movido para espaço livre: destaca apenas esse recado criando nova pilha
 *   e preservando os demais na pilha original.
 * - Para empilhamento em outra pilha: move para a pilha alvo e remove a pilha original se ficar vazia.
 * - Rejeita auto-empilhamento e no-op na mesma posição com segurança.
 */
export async function moveNote(
  db: D1Database,
  noteId: string,
  placement: NotePlacement,
  requesterOwnerHash: string | null,
  isAdmin: boolean,
  now = Date.now(),
): Promise<MoveNoteResponseDTO> {
  const note = await db
    .prepare(
      `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
       FROM notes
       WHERE id = ?1`,
    )
    .bind(noteId)
    .first<NoteRow>();

  if (!note || note.deleted_at !== null) {
    throw new RepositoryError('NOTE_NOT_FOUND', 404, 'Recado não encontrado.');
  }

  const authorized =
    isAdmin ||
    (requesterOwnerHash !== null &&
      constantTimeEqual(note.owner_token_hash, requesterOwnerHash));

  if (!authorized) {
    throw new RepositoryError(
      'FORBIDDEN',
      403,
      'Você só pode mover recados criados neste navegador.',
    );
  }

  const sourceStack = await db
    .prepare(
      `SELECT id, x, y, pin_color, rotation, created_at, deleted_at
       FROM stacks
       WHERE id = ?1 AND deleted_at IS NULL`,
    )
    .bind(note.stack_id)
    .first<StackRow>();

  if (!sourceStack) {
    throw new RepositoryError('STACK_NOT_FOUND', 404, 'Pilha de origem não encontrada.');
  }

  if (placement.kind === 'merge-stack') {
    if (placement.stackId === sourceStack.id) {
      throw new RepositoryError(
        'SELF_STACK_NOOP',
        400,
        'Este recado já está nesta pilha.',
      );
    }

    await db.batch([
      db
        .prepare(
          `UPDATE notes
           SET stack_id = ?1
           WHERE id = ?2
             AND stack_id = ?3
             AND deleted_at IS NULL
             AND EXISTS (
               SELECT 1 FROM stacks WHERE id = ?1 AND deleted_at IS NULL
             )`,
        )
        .bind(placement.stackId, note.id, sourceStack.id),
      db
        .prepare(
          `UPDATE stacks
           SET deleted_at = ?1
           WHERE id = ?2
             AND deleted_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM notes WHERE stack_id = ?2 AND deleted_at IS NULL
             )`,
        )
        .bind(now, sourceStack.id),
    ]);

    const verifiedNote = await db
      .prepare(
        `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
         FROM notes
         WHERE id = ?1 AND deleted_at IS NULL`,
      )
      .bind(note.id)
      .first<NoteRow>();

    if (!verifiedNote || verifiedNote.stack_id !== placement.stackId) {
      throw new RepositoryError(
        'STACK_NOT_FOUND',
        404,
        'A pilha de destino não existe mais no mural.',
      );
    }

    const targetStackRow = await db
      .prepare(
        `SELECT id, x, y, pin_color, rotation, created_at, deleted_at
         FROM stacks
         WHERE id = ?1 AND deleted_at IS NULL`,
      )
      .bind(placement.stackId)
      .first<StackRow>();

    if (!targetStackRow) {
      throw new RepositoryError(
        'STACK_NOT_FOUND',
        404,
        'A pilha de destino não existe mais no mural.',
      );
    }

    const targetNotesResult = await db
      .prepare(
        `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
         FROM notes
         WHERE stack_id = ?1 AND deleted_at IS NULL
         ORDER BY created_at DESC, id DESC`,
      )
      .bind(targetStackRow.id)
      .all<NoteRow>();

    const updatedSourceRow = await db
      .prepare(
        `SELECT id, x, y, pin_color, rotation, created_at, deleted_at
         FROM stacks
         WHERE id = ?1 AND deleted_at IS NULL`,
      )
      .bind(sourceStack.id)
      .first<StackRow>();

    let remainingSourceDTO: StackDTO | null = null;
    if (updatedSourceRow) {
      const sourceNotesResult = await db
        .prepare(
          `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
           FROM notes
           WHERE stack_id = ?1 AND deleted_at IS NULL
           ORDER BY created_at DESC, id DESC`,
        )
        .bind(sourceStack.id)
        .all<NoteRow>();
      const sourceNotes = sourceNotesResult.results ?? [];
      if (sourceNotes.length > 0) {
        remainingSourceDTO = toStackDTO(
          updatedSourceRow,
          sourceNotes,
          requesterOwnerHash,
        );
      }
    }

    return {
      movedNote: toNoteDTO(verifiedNote, requesterOwnerHash),
      sourceStackId: sourceStack.id,
      sourceStack: remainingSourceDTO,
      targetStack: toStackDTO(
        targetStackRow,
        targetNotesResult.results ?? [],
        requesterOwnerHash,
      ),
    };
  }

  // placement.kind === 'new-stack'
  const boundsCheck = validateNewStackPosition(placement.x, placement.y, []);
  if (!boundsCheck.ok) {
    throw new RepositoryError(
      'OUT_OF_BOUNDS',
      400,
      'Posição fora das margens válidas da cortiça.',
    );
  }

  const activeInSource = await db
    .prepare(
      `SELECT COUNT(*) as total FROM notes WHERE stack_id = ?1 AND deleted_at IS NULL`,
    )
    .bind(sourceStack.id)
    .first<{ total: number }>();

  // Subcaso A: pilha de recado único -> tenta reposicionar a própria pilha atomicamente
  if ((activeInSource?.total ?? 0) === 1) {
    if (
      Math.abs(boundsCheck.x - sourceStack.x) < 12 &&
      Math.abs(boundsCheck.y - sourceStack.y) < 12
    ) {
      throw new RepositoryError(
        'NOOP_MOVE',
        400,
        'O recado já está nessa posição.',
      );
    }

    await db
      .prepare(
        `UPDATE stacks
         SET x = ?1, y = ?2
         WHERE id = ?3
           AND deleted_at IS NULL
           AND (SELECT COUNT(*) FROM notes WHERE stack_id = ?3 AND deleted_at IS NULL) = 1
           AND NOT EXISTS (
             SELECT 1 FROM stacks other
             WHERE other.id != ?3
               AND other.deleted_at IS NULL
               AND ABS(other.x - ?1) < ?4
               AND ABS(other.y - ?2) < ?5
           )`,
      )
      .bind(
        boundsCheck.x,
        boundsCheck.y,
        sourceStack.id,
        MIN_COLLISION_DX,
        MIN_COLLISION_DY,
      )
      .run();

    const movedStackRow = await db
      .prepare(
        `SELECT id, x, y, pin_color, rotation, created_at, deleted_at
         FROM stacks
         WHERE id = ?1 AND deleted_at IS NULL`,
      )
      .bind(sourceStack.id)
      .first<StackRow>();

    if (
      movedStackRow &&
      movedStackRow.x === boundsCheck.x &&
      movedStackRow.y === boundsCheck.y
    ) {
      const movedNoteDTO = toNoteDTO(note, requesterOwnerHash);
      const movedStackDTO = toStackDTO(movedStackRow, [note], requesterOwnerHash);
      return {
        movedNote: movedNoteDTO,
        sourceStackId: sourceStack.id,
        sourceStack: movedStackDTO,
        targetStack: movedStackDTO,
      };
    }

    // Verifica se outro recado entrou na pilha concorrentemente; se não, foi colisão real
    const countAfter = await db
      .prepare(
        `SELECT COUNT(*) as total FROM notes WHERE stack_id = ?1 AND deleted_at IS NULL`,
      )
      .bind(sourceStack.id)
      .first<{ total: number }>();

    if ((countAfter?.total ?? 0) <= 1) {
      throw new RepositoryError(
        'POSITION_COLLISION',
        409,
        'Esse espaço está ocupado por outra pilha. Escolha outro espaço livre ou empilhe em um alfinete.',
      );
    }
    // Caso contrário (countAfter > 1), cai no Subcaso B destacando apenas o recado autoral!
  }

  // Subcaso B: destaca o recado autoral para uma nova pilha em espaço livre atomicamente
  const newStackId = generateId();
  const pinColor = pickPinColor(newStackId);
  const rotation = pickNoteRotation(newStackId);

  await db.batch([
    db
      .prepare(
        `INSERT INTO stacks (id, x, y, pin_color, rotation, created_at, deleted_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, NULL
         WHERE NOT EXISTS (
           SELECT 1 FROM stacks
           WHERE deleted_at IS NULL
             AND ABS(x - ?2) < ?7
             AND ABS(y - ?3) < ?8
         )`,
      )
      .bind(
        newStackId,
        boundsCheck.x,
        boundsCheck.y,
        pinColor,
        rotation,
        now,
        MIN_COLLISION_DX,
        MIN_COLLISION_DY,
      ),
    db
      .prepare(
        `UPDATE notes
         SET stack_id = ?1
         WHERE id = ?2
           AND stack_id = ?3
           AND deleted_at IS NULL
           AND EXISTS (
             SELECT 1 FROM stacks WHERE id = ?1 AND deleted_at IS NULL
           )`,
      )
      .bind(newStackId, note.id, sourceStack.id),
    db
      .prepare(
        `UPDATE stacks
         SET deleted_at = ?1
         WHERE id = ?2
           AND deleted_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM notes WHERE stack_id = ?2 AND deleted_at IS NULL
           )`,
      )
      .bind(now, sourceStack.id),
  ]);

  const detachedNote = await db
    .prepare(
      `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
       FROM notes
       WHERE id = ?1 AND deleted_at IS NULL`,
    )
    .bind(note.id)
    .first<NoteRow>();

  if (!detachedNote || detachedNote.stack_id !== newStackId) {
    throw new RepositoryError(
      'POSITION_COLLISION',
      409,
      'Esse espaço acabou de ser ocupado. Escolha outro espaço livre ou empilhe em um alfinete.',
    );
  }

  const remainingSourceRow = await db
    .prepare(
      `SELECT id, x, y, pin_color, rotation, created_at, deleted_at
       FROM stacks
       WHERE id = ?1 AND deleted_at IS NULL`,
    )
    .bind(sourceStack.id)
    .first<StackRow>();

  let remainingSourceDTO: StackDTO | null = null;
  if (remainingSourceRow) {
    const sourceNotesResult = await db
      .prepare(
        `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
         FROM notes
         WHERE stack_id = ?1 AND deleted_at IS NULL
         ORDER BY created_at DESC, id DESC`,
      )
      .bind(sourceStack.id)
      .all<NoteRow>();
    const remainingNotes = sourceNotesResult.results ?? [];
    if (remainingNotes.length > 0) {
      remainingSourceDTO = toStackDTO(
        remainingSourceRow,
        remainingNotes,
        requesterOwnerHash,
      );
    }
  }

  const movedNoteDTO = toNoteDTO(detachedNote, requesterOwnerHash);
  const newStackDTO: StackDTO = {
    id: newStackId,
    x: boundsCheck.x,
    y: boundsCheck.y,
    pinColor,
    rotation,
    createdAt: now,
    count: 1,
    notes: [movedNoteDTO],
  };

  return {
    movedNote: movedNoteDTO,
    sourceStackId: sourceStack.id,
    sourceStack: remainingSourceDTO,
    targetStack: newStackDTO,
  };
}

/**
 * Move uma pilha inteira (todos os recados ativos juntos):
 * - Para espaço livre: atualiza (x, y) da pilha atomicamente sem colidir com outras.
 * - Para outra pilha: transfere todos os recados ativos para a pilha destino e remove a pilha de origem.
 * Exige que o solicitante seja autor de ao menos um recado ativo da pilha (ou admin).
 */
export async function moveStack(
  db: D1Database,
  stackId: string,
  placement: NotePlacement,
  requesterOwnerHash: string | null,
  isAdmin: boolean,
  now = Date.now(),
): Promise<MoveStackResponseDTO> {
  const sourceStack = await db
    .prepare(
      `SELECT id, x, y, pin_color, rotation, created_at, deleted_at
       FROM stacks
       WHERE id = ?1 AND deleted_at IS NULL`,
    )
    .bind(stackId)
    .first<StackRow>();

  if (!sourceStack) {
    throw new RepositoryError('STACK_NOT_FOUND', 404, 'Pilha não encontrada.');
  }

  const sourceNotesResult = await db
    .prepare(
      `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
       FROM notes
       WHERE stack_id = ?1 AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC`,
    )
    .bind(sourceStack.id)
    .all<NoteRow>();

  const sourceNotes = sourceNotesResult.results ?? [];
  if (sourceNotes.length === 0) {
    throw new RepositoryError('STACK_NOT_FOUND', 404, 'Pilha vazia ou removida.');
  }

  const authorized =
    isAdmin ||
    (requesterOwnerHash !== null &&
      sourceNotes.some((n) => constantTimeEqual(n.owner_token_hash, requesterOwnerHash)));

  if (!authorized) {
    throw new RepositoryError(
      'FORBIDDEN',
      403,
      'Você só pode mover pilhas que contenham um recado criado neste navegador.',
    );
  }

  if (placement.kind === 'merge-stack') {
    if (placement.stackId === sourceStack.id) {
      throw new RepositoryError(
        'SELF_STACK_NOOP',
        400,
        'Esta pilha já está nessa posição.',
      );
    }

    await db.batch([
      db
        .prepare(
          `UPDATE notes
           SET stack_id = ?1
           WHERE stack_id = ?2
             AND deleted_at IS NULL
             AND EXISTS (
               SELECT 1 FROM stacks WHERE id = ?1 AND deleted_at IS NULL
             )`,
        )
        .bind(placement.stackId, sourceStack.id),
      db
        .prepare(
          `UPDATE stacks
           SET deleted_at = ?1
           WHERE id = ?2
             AND deleted_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM notes WHERE stack_id = ?2 AND deleted_at IS NULL
             )`,
        )
        .bind(now, sourceStack.id),
    ]);

    const targetStackRow = await db
      .prepare(
        `SELECT id, x, y, pin_color, rotation, created_at, deleted_at
         FROM stacks
         WHERE id = ?1 AND deleted_at IS NULL`,
      )
      .bind(placement.stackId)
      .first<StackRow>();

    if (!targetStackRow) {
      throw new RepositoryError(
        'STACK_NOT_FOUND',
        404,
        'A pilha de destino não existe mais no mural.',
      );
    }

    const targetNotesResult = await db
      .prepare(
        `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
         FROM notes
         WHERE stack_id = ?1 AND deleted_at IS NULL
         ORDER BY created_at DESC, id DESC`,
      )
      .bind(targetStackRow.id)
      .all<NoteRow>();

    const targetNotes = targetNotesResult.results ?? [];
    return {
      sourceStackId: sourceStack.id,
      targetStack: toStackDTO(targetStackRow, targetNotes, requesterOwnerHash),
      merged: true,
    };
  }

  // Novo espaço livre para a pilha inteira
  const boundsCheck = validateNewStackPosition(placement.x, placement.y, []);
  if (!boundsCheck.ok) {
    throw new RepositoryError(
      'OUT_OF_BOUNDS',
      400,
      'Posição fora das margens válidas da cortiça.',
    );
  }

  if (
    Math.abs(boundsCheck.x - sourceStack.x) < 12 &&
    Math.abs(boundsCheck.y - sourceStack.y) < 12
  ) {
    throw new RepositoryError(
      'NOOP_MOVE',
      400,
      'A pilha já está nessa posição.',
    );
  }

  await db
    .prepare(
      `UPDATE stacks
       SET x = ?1, y = ?2
       WHERE id = ?3
         AND deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM stacks other
           WHERE other.id != ?3
             AND other.deleted_at IS NULL
             AND ABS(other.x - ?1) < ?4
             AND ABS(other.y - ?2) < ?5
         )`,
    )
    .bind(
      boundsCheck.x,
      boundsCheck.y,
      sourceStack.id,
      MIN_COLLISION_DX,
      MIN_COLLISION_DY,
    )
    .run();

  const movedStackRow = await db
    .prepare(
      `SELECT id, x, y, pin_color, rotation, created_at, deleted_at
       FROM stacks
       WHERE id = ?1 AND deleted_at IS NULL`,
    )
    .bind(sourceStack.id)
    .first<StackRow>();

  if (
    !movedStackRow ||
    movedStackRow.x !== boundsCheck.x ||
    movedStackRow.y !== boundsCheck.y
  ) {
    throw new RepositoryError(
      'POSITION_COLLISION',
      409,
      'Esse espaço colide com outra pilha. Escolha outro espaço livre ou empilhe sobre ela.',
    );
  }

  const updatedNotesResult = await db
    .prepare(
      `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
       FROM notes
       WHERE stack_id = ?1 AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC`,
    )
    .bind(movedStackRow.id)
    .all<NoteRow>();

  return {
    sourceStackId: sourceStack.id,
    targetStack: toStackDTO(
      movedStackRow,
      updatedNotesResult.results ?? sourceNotes,
      requesterOwnerHash,
    ),
    merged: false,
  };
}

export interface UpdateNoteInput {
  noteId: string;
  message: string;
  style?: NoteStyle | undefined;
  requesterOwnerHash: string | null;
  isAdmin: boolean;
  /** undefined = mantém imagem atual, null = remove imagem, string = substitui */
  imageKey?: string | null;
  imageMime?: string | null;
}

export async function verifyNoteOwnershipForUpdate(
  db: D1Database,
  noteId: string,
  requesterOwnerHash: string | null,
  isAdmin: boolean,
): Promise<{ previousImageKey: string | null }> {
  const note = await db
    .prepare(
      `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
       FROM notes
       WHERE id = ?1`,
    )
    .bind(noteId)
    .first<NoteRow>();

  if (!note || note.deleted_at !== null) {
    throw new RepositoryError('NOTE_NOT_FOUND', 404, 'Recado não encontrado.');
  }

  const authorized =
    isAdmin ||
    (requesterOwnerHash !== null &&
      constantTimeEqual(note.owner_token_hash, requesterOwnerHash));

  if (!authorized) {
    throw new RepositoryError(
      'FORBIDDEN',
      403,
      'Você só pode editar recados criados neste navegador.',
    );
  }

  return { previousImageKey: note.image_key };
}

export async function updateNote(
  db: D1Database,
  input: UpdateNoteInput,
): Promise<{ note: NoteDTO; stack: StackDTO; replacedImageKey: string | null }> {
  const existing = await db
    .prepare(
      `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
       FROM notes
       WHERE id = ?1`,
    )
    .bind(input.noteId)
    .first<NoteRow>();

  if (!existing || existing.deleted_at !== null) {
    throw new RepositoryError('NOTE_NOT_FOUND', 404, 'Recado não encontrado.');
  }

  const authorized =
    input.isAdmin ||
    (input.requesterOwnerHash !== null &&
      constantTimeEqual(existing.owner_token_hash, input.requesterOwnerHash));

  if (!authorized) {
    throw new RepositoryError(
      'FORBIDDEN',
      403,
      'Você só pode editar recados criados neste navegador.',
    );
  }

  const styleJson = serializeNoteStyle(input.style, input.message);
  const nextImageKey =
    input.imageKey === undefined ? existing.image_key : input.imageKey;
  const nextImageMime =
    input.imageKey === undefined ? existing.image_mime : (input.imageMime ?? null);

  await db
    .prepare(
      `UPDATE notes
       SET message = ?1, style_json = ?2, image_key = ?3, image_mime = ?4
       WHERE id = ?5 AND deleted_at IS NULL`,
    )
    .bind(input.message, styleJson, nextImageKey, nextImageMime, input.noteId)
    .run();

  const updatedRow = await db
    .prepare(
      `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
       FROM notes
       WHERE id = ?1 AND deleted_at IS NULL`,
    )
    .bind(input.noteId)
    .first<NoteRow>();

  if (!updatedRow) {
    throw new RepositoryError('NOTE_NOT_FOUND', 404, 'Recado não encontrado.');
  }

  const stackRow = await db
    .prepare(
      `SELECT id, x, y, pin_color, rotation, created_at, deleted_at
       FROM stacks
       WHERE id = ?1 AND deleted_at IS NULL`,
    )
    .bind(updatedRow.stack_id)
    .first<StackRow>();

  if (!stackRow) {
    throw new RepositoryError('STACK_NOT_FOUND', 404, 'Pilha não encontrada.');
  }

  const stackNotesResult = await db
    .prepare(
      `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
       FROM notes
       WHERE stack_id = ?1 AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC`,
    )
    .bind(stackRow.id)
    .all<NoteRow>();

  const replacedImageKey =
    input.imageKey !== undefined &&
    existing.image_key !== null &&
    existing.image_key !== nextImageKey
      ? existing.image_key
      : null;

  return {
    note: toNoteDTO(updatedRow, input.requesterOwnerHash),
    stack: toStackDTO(
      stackRow,
      stackNotesResult.results ?? [],
      input.requesterOwnerHash,
    ),
    replacedImageKey,
  };
}

export async function softDeleteNote(
  db: D1Database,
  noteId: string,
  requesterOwnerHash: string | null,
  isAdmin: boolean,
  now = Date.now(),
  undoWindowMs = DEFAULT_UNDO_WINDOW_MS,
): Promise<{
  deletedNoteId: string;
  stackId: string;
  stackRemoved: boolean;
  undoExpiresAt: number;
}> {
  const note = await db
    .prepare(
      `SELECT id, stack_id, owner_token_hash, deleted_at
       FROM notes
       WHERE id = ?1`,
    )
    .bind(noteId)
    .first<{
      id: string;
      stack_id: string;
      owner_token_hash: string;
      deleted_at: number | null;
    }>();

  if (!note || note.deleted_at !== null) {
    throw new RepositoryError('NOTE_NOT_FOUND', 404, 'Recado não encontrado.');
  }

  const authorized =
    isAdmin ||
    (requesterOwnerHash !== null &&
      constantTimeEqual(note.owner_token_hash, requesterOwnerHash));

  if (!authorized) {
    throw new RepositoryError(
      'FORBIDDEN',
      403,
      'Você só pode remover recados criados neste navegador.',
    );
  }

  const undoExpiresAt = now + undoWindowMs;

  // Soft-delete atômico do recado e, se for o último recado ativo, da pilha
  await db.batch([
    db
      .prepare(
        `UPDATE notes
         SET deleted_at = ?1, undo_expires_at = ?2
         WHERE id = ?3 AND deleted_at IS NULL`,
      )
      .bind(now, undoExpiresAt, noteId),
    db
      .prepare(
        `UPDATE stacks
         SET deleted_at = ?1
         WHERE id = ?2
           AND deleted_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM notes WHERE stack_id = ?2 AND deleted_at IS NULL
           )`,
      )
      .bind(now, note.stack_id),
  ]);

  const stackRow = await db
    .prepare(`SELECT deleted_at FROM stacks WHERE id = ?1`)
    .bind(note.stack_id)
    .first<{ deleted_at: number | null }>();

  return {
    deletedNoteId: noteId,
    stackId: note.stack_id,
    stackRemoved: stackRow?.deleted_at !== null,
    undoExpiresAt,
  };
}

/**
 * Restaura recado soft-deleted atomicamente preservando a ordem exata (created_at).
 * Se a pilha original também foi removida, a restauração revalida colisão DENTRO da mesma
 * transação SQLite (UPDATE ... WHERE NOT EXISTS), impedindo qualquer condição de corrida
 * contra criações simultâneas sem nunca remover o estado confirmado de outro usuário.
 */
export async function undoSoftDeleteNote(
  db: D1Database,
  noteId: string,
  requesterOwnerHash: string | null,
  isAdmin: boolean,
  now = Date.now(),
): Promise<{ restoredNote: NoteDTO; stack: StackDTO }> {
  const note = await db
    .prepare(
      `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
       FROM notes
       WHERE id = ?1`,
    )
    .bind(noteId)
    .first<NoteRow>();

  if (!note || note.deleted_at === null) {
    throw new RepositoryError(
      'UNDO_NOT_AVAILABLE',
      404,
      'Recado não encontrado para desfazer remoção.',
    );
  }

  const authorized =
    isAdmin ||
    (requesterOwnerHash !== null &&
      constantTimeEqual(note.owner_token_hash, requesterOwnerHash));

  if (!authorized) {
    throw new RepositoryError(
      'FORBIDDEN',
      403,
      'Você não tem permissão para restaurar este recado.',
    );
  }

  if (note.undo_expires_at === null || now > note.undo_expires_at) {
    throw new RepositoryError(
      'UNDO_EXPIRED',
      410,
      'O tempo para desfazer a remoção já expirou.',
    );
  }

  // Transação atômica SQLite:
  // 1) Se a pilha estiver soft-deleted, restaura-a SOMENTE se nenhuma outra pilha ativa colidir com (x, y).
  // 2) Restaura o recado SOMENTE se a pilha estiver ativa e dentro do prazo de undo.
  await db.batch([
    db
      .prepare(
        `UPDATE stacks
         SET deleted_at = NULL
         WHERE id = ?1
           AND deleted_at IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM stacks other
             WHERE other.id != ?1
               AND other.deleted_at IS NULL
               AND ABS(other.x - stacks.x) < ?2
               AND ABS(other.y - stacks.y) < ?3
           )`,
      )
      .bind(note.stack_id, MIN_COLLISION_DX, MIN_COLLISION_DY),
    db
      .prepare(
        `UPDATE notes
         SET deleted_at = NULL, undo_expires_at = NULL
         WHERE id = ?1
           AND deleted_at IS NOT NULL
           AND undo_expires_at IS NOT NULL
           AND undo_expires_at >= ?2
           AND EXISTS (
             SELECT 1 FROM stacks s WHERE s.id = notes.stack_id AND s.deleted_at IS NULL
           )`,
      )
      .bind(note.id, now),
  ]);

  const verifyNote = await db
    .prepare(
      `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
       FROM notes
       WHERE id = ?1`,
    )
    .bind(note.id)
    .first<NoteRow>();

  if (!verifyNote || verifyNote.deleted_at !== null) {
    throw new RepositoryError(
      'UNDO_POSITION_OCCUPIED',
      409,
      'O espaço original no mural já foi ocupado por outra pilha.',
    );
  }

  const stack = await db
    .prepare(
      `SELECT id, x, y, pin_color, rotation, created_at, deleted_at
       FROM stacks
       WHERE id = ?1 AND deleted_at IS NULL`,
    )
    .bind(note.stack_id)
    .first<StackRow>();

  if (!stack) {
    throw new RepositoryError('STACK_NOT_FOUND', 404, 'Pilha original não encontrada.');
  }

  const stackNotesResult = await db
    .prepare(
      `SELECT id, stack_id, message, style_json, image_key, image_mime, owner_token_hash, created_at, deleted_at, undo_expires_at
       FROM notes
       WHERE stack_id = ?1 AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC`,
    )
    .bind(stack.id)
    .all<NoteRow>();

  const stackDTO = toStackDTO(
    stack,
    stackNotesResult.results ?? [],
    requesterOwnerHash,
  );
  const restoredNote = toNoteDTO(verifyNote, requesterOwnerHash);

  return { restoredNote, stack: stackDTO };
}

export async function getActiveImageMeta(
  db: D1Database,
  imageKey: string,
): Promise<{ imageKey: string; imageMime: string } | null> {
  const row = await db
    .prepare(
      `SELECT n.image_key, n.image_mime
       FROM notes n
       INNER JOIN stacks s ON s.id = n.stack_id
       WHERE n.image_key = ?1 AND n.deleted_at IS NULL AND s.deleted_at IS NULL
       LIMIT 1`,
    )
    .bind(imageKey)
    .first<{ image_key: string; image_mime: string }>();

  if (!row) return null;
  return { imageKey: row.image_key, imageMime: row.image_mime };
}

/**
 * Remove definitivamente notas soft-deleted cujo prazo de undo expirou (lote limitado),
 * retornando as chaves de imagem para limpeza best-effort no Filebase.
 */
export async function purgeExpiredDeletedNotes(
  db: D1Database,
  now = Date.now(),
  maxBatch = 15,
): Promise<string[]> {
  const expired = await db
    .prepare(
      `SELECT id, stack_id, image_key
       FROM notes
       WHERE deleted_at IS NOT NULL AND undo_expires_at IS NOT NULL AND undo_expires_at < ?1
       LIMIT ?2`,
    )
    .bind(now, maxBatch)
    .all<{ id: string; stack_id: string; image_key: string | null }>();

  const rows = expired.results ?? [];
  if (rows.length === 0) return [];

  const imageKeys: string[] = [];
  const statements: D1PreparedStatement[] = [];
  const touchedStacks = new Set<string>();

  for (const row of rows) {
    if (row.image_key) {
      imageKeys.push(row.image_key);
    }
    touchedStacks.add(row.stack_id);
    statements.push(db.prepare(`DELETE FROM notes WHERE id = ?1`).bind(row.id));
  }

  for (const stackId of touchedStacks) {
    statements.push(
      db
        .prepare(
          `DELETE FROM stacks
           WHERE id = ?1
             AND deleted_at IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM notes WHERE stack_id = ?1)`,
        )
        .bind(stackId),
    );
  }

  await db.batch(statements);
  return imageKeys;
}
