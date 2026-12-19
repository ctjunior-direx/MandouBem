import {
  pickNoteRotation,
  pickPinColor,
  validateNewStackPosition,
} from '../shared/board-geometry';
import { inspectRasterImage } from '../shared/image-validation';
import { normalizeNoteStyle, validateMessage } from '../shared/text-rules';
import type {
  CreateNotePlacement,
  CreateNoteResponseDTO,
  DeleteNoteResponseDTO,
  MoveNoteResponseDTO,
  MoveStackResponseDTO,
  NoteDTO,
  NoteImageUpdate,
  NotePlacement,
  NoteStyle,
  StackDTO,
  UndoNoteResponseDTO,
  UpdateNoteResponseDTO,
} from '../shared/types';

export const DEMO_STORAGE_KEY = 'mandou-bem-demo-board-v1';
const DEMO_UNDO_WINDOW_MS = 20_000;

/**
 * IDs exatos das antigas notas ilustrativas de versões anteriores do cache local.
 * Usados exclusivamente na migração para remover dados ilustrativos sem tocar
 * em nenhum recado genuíno criado pelo usuário (nunca filtra por texto arbitrário).
 */
export const LEGACY_ILLUSTRATIVE_NOTE_IDS: ReadonlySet<string> = new Set([
  'demo-note-1a',
  'demo-note-1b',
  'demo-note-1c',
  'demo-note-2a',
  'demo-note-2b',
  'demo-note-3a',
]);

interface LegacyCachedNote extends NoteDTO {
  isIllustrative?: boolean;
}

interface LegacyCachedStack extends Omit<StackDTO, 'notes'> {
  notes: LegacyCachedNote[];
}

interface DemoDeletedRecord {
  note: NoteDTO;
  stackSnapshot: StackDTO;
  stackWasRemoved: boolean;
  undoExpiresAt: number;
}

interface DemoPersistedState {
  stacks: StackDTO[];
}

const deletedCache = new Map<string, DemoDeletedRecord>();
let memoryState: DemoPersistedState | null = null;

/**
 * Remove exclusivamente notas marcadas como `isIllustrative: true` ou pertencentes
 * aos IDs legados conhecidos de seed, preservando integralmente recados e imagens
 * genuínos criados pelo usuário (inclusive se empilhados sobre uma pilha antiga).
 */
export function sanitizeLegacyDemoState(rawStacks: readonly LegacyCachedStack[]): {
  stacks: StackDTO[];
  didMigrate: boolean;
} {
  let didMigrate = false;
  const cleanedStacks: StackDTO[] = [];

  for (const stack of rawStacks) {
    if (!stack || !Array.isArray(stack.notes)) {
      didMigrate = true;
      continue;
    }

    const keptNotes: NoteDTO[] = [];
    for (const rawNote of stack.notes) {
      const isLegacySeed =
        rawNote.isIllustrative === true ||
        LEGACY_ILLUSTRATIVE_NOTE_IDS.has(rawNote.id);
      if (isLegacySeed) {
        didMigrate = true;
        continue;
      }

      // Remove a propriedade legada caso exista como false
      if ('isIllustrative' in rawNote) {
        didMigrate = true;
      }
      keptNotes.push({
        id: rawNote.id,
        stackId: rawNote.stackId,
        message: rawNote.message,
        style: normalizeNoteStyle(rawNote.style),
        imageUrl: rawNote.imageUrl,
        createdAt: rawNote.createdAt,
        isOwned: rawNote.isOwned,
      });
    }

    if (keptNotes.length === 0) {
      didMigrate = true;
      continue;
    }

    if (stack.count !== keptNotes.length) {
      didMigrate = true;
    }

    cleanedStacks.push({
      id: stack.id,
      x: stack.x,
      y: stack.y,
      pinColor: stack.pinColor,
      rotation: stack.rotation,
      createdAt: stack.createdAt,
      count: keptNotes.length,
      notes: keptNotes,
    });
  }

  return { stacks: cleanedStacks, didMigrate };
}

/**
 * Reinicia cache em memória (útil para testes determinísticos de inicialização e migração).
 */
export function resetDemoStoreMemory(): void {
  memoryState = null;
  deletedCache.clear();
}

function loadState(): DemoPersistedState {
  if (memoryState) {
    return memoryState;
  }
  try {
    const raw = localStorage.getItem(DEMO_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { stacks?: LegacyCachedStack[] };
      if (parsed && Array.isArray(parsed.stacks)) {
        const { stacks, didMigrate } = sanitizeLegacyDemoState(parsed.stacks);
        memoryState = { stacks };
        if (didMigrate) {
          saveState(memoryState);
        }
        return memoryState;
      }
    }
  } catch {
    // Storage indisponível
  }

  // Mural inicial SEMPRE vazio — sem exemplos ilustrativos
  memoryState = { stacks: [] };
  saveState(memoryState);
  return memoryState;
}

function saveState(state: DemoPersistedState): void {
  memoryState = state;
  try {
    localStorage.setItem(DEMO_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Storage cheio ou bloqueado — mantém em memória durante a sessão
  }
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Falha ao ler imagem local.'));
      }
    };
    reader.onerror = () => reject(new Error('Falha ao ler imagem local.'));
    reader.readAsDataURL(file);
  });
}

export function listDemoStacks(): StackDTO[] {
  return structuredClone(loadState().stacks);
}

export async function createDemoNote(
  rawMessage: string,
  placement: CreateNotePlacement,
  imageFile: File | null,
  rawStyle?: NoteStyle,
): Promise<CreateNoteResponseDTO> {
  const msgCheck = validateMessage(rawMessage);
  if (!msgCheck.ok) {
    throw new Error(msgCheck.errorMessage ?? 'Mensagem inválida.');
  }
  const style = normalizeNoteStyle(rawStyle, msgCheck.normalized);

  let imageUrl: string | null = null;
  if (imageFile) {
    const bytes = new Uint8Array(await imageFile.arrayBuffer());
    const check = inspectRasterImage(bytes);
    if (!check.ok) {
      throw new Error(check.message);
    }
    imageUrl = await fileToDataUrl(imageFile);
  }

  const state = loadState();
  const now = Date.now();
  const noteId = crypto.randomUUID();

  if (placement.kind === 'new-stack') {
    const check = validateNewStackPosition(placement.x, placement.y, state.stacks);
    if (!check.ok) {
      throw new Error(
        check.reason === 'OUT_OF_BOUNDS'
          ? 'Posição fora das margens válidas da cortiça.'
          : 'Esse espaço colide com outra pilha. Escolha um espaço livre ou aponte para o alfinete/borda.',
      );
    }

    const stackId = crypto.randomUUID();
    const note: NoteDTO = {
      id: noteId,
      stackId,
      message: msgCheck.normalized,
      style,
      imageUrl,
      createdAt: now,
      isOwned: true,
    };
    const stack: StackDTO = {
      id: stackId,
      x: check.x,
      y: check.y,
      pinColor: pickPinColor(stackId),
      rotation: pickNoteRotation(stackId),
      createdAt: now,
      count: 1,
      notes: [note],
    };
    state.stacks.push(stack);
    saveState(state);
    return { stack: structuredClone(stack), note: structuredClone(note) };
  }

  const target = state.stacks.find((s) => s.id === placement.stackId);
  if (!target) {
    throw new Error('A pilha de destino não foi encontrada.');
  }

  const note: NoteDTO = {
    id: noteId,
    stackId: target.id,
    message: msgCheck.normalized,
    style,
    imageUrl,
    createdAt: now,
    isOwned: true,
  };

  target.notes.unshift(note);
  target.count = target.notes.length;
  saveState(state);
  return { stack: structuredClone(target), note: structuredClone(note) };
}

/**
 * Reposiciona um recado autoral existente (sem duplicar, perder imagem nem mudar autoria).
 * - Pilha única para espaço livre: reposiciona a pilha (rejeita no-op na mesma coordenada).
 * - Nota de pilha múltipla para espaço livre: destaca a nota criando nova pilha e mantendo a antiga.
 * - Qualquer nota autoral para alfinete/borda de outra pilha: transfere e remove pilha antiga se ficar vazia.
 */
export function moveDemoNote(
  noteId: string,
  placement: NotePlacement,
): MoveNoteResponseDTO {
  const state = loadState();
  const sourceIndex = state.stacks.findIndex((s) =>
    s.notes.some((n) => n.id === noteId),
  );
  if (sourceIndex === -1) {
    throw new Error('Recado não encontrado.');
  }

  const sourceStack = state.stacks[sourceIndex];
  if (!sourceStack) {
    throw new Error('Recado não encontrado.');
  }
  const noteIndex = sourceStack.notes.findIndex((n) => n.id === noteId);
  const note = sourceStack.notes[noteIndex];
  if (!note) {
    throw new Error('Recado não encontrado.');
  }
  if (!note.isOwned) {
    throw new Error('Você só pode mover recados criados neste navegador.');
  }

  if (placement.kind === 'merge-stack') {
    if (placement.stackId === sourceStack.id) {
      throw new Error('Este recado já está nesta pilha.');
    }
    const targetStack = state.stacks.find((s) => s.id === placement.stackId);
    if (!targetStack) {
      throw new Error('A pilha de destino não foi encontrada.');
    }

    sourceStack.notes.splice(noteIndex, 1);
    sourceStack.count = sourceStack.notes.length;

    const movedNote: NoteDTO = { ...note, stackId: targetStack.id };
    targetStack.notes.push(movedNote);
    targetStack.notes.sort((a, b) => b.createdAt - a.createdAt);
    targetStack.count = targetStack.notes.length;

    let remainingSource: StackDTO | null = sourceStack;
    if (sourceStack.notes.length === 0) {
      state.stacks.splice(sourceIndex, 1);
      remainingSource = null;
    }

    saveState(state);
    return {
      movedNote: structuredClone(movedNote),
      sourceStackId: sourceStack.id,
      sourceStack: remainingSource ? structuredClone(remainingSource) : null,
      targetStack: structuredClone(targetStack),
    };
  }

  // placement.kind === 'new-stack'
  const isSingleNoteStack = sourceStack.notes.length === 1;
  if (isSingleNoteStack) {
    if (
      Math.abs(placement.x - sourceStack.x) < 12 &&
      Math.abs(placement.y - sourceStack.y) < 12
    ) {
      throw new Error('O recado já está nessa posição.');
    }

    const otherStacks = state.stacks.filter((s) => s.id !== sourceStack.id);
    const check = validateNewStackPosition(placement.x, placement.y, otherStacks);
    if (!check.ok) {
      throw new Error(
        check.reason === 'OUT_OF_BOUNDS'
          ? 'Posição fora das margens válidas da cortiça.'
          : 'Esse espaço colide com outra pilha. Escolha um espaço livre ou aponte para o alfinete/borda.',
      );
    }

    sourceStack.x = check.x;
    sourceStack.y = check.y;
    saveState(state);
    return {
      movedNote: structuredClone(note),
      sourceStackId: sourceStack.id,
      sourceStack: structuredClone(sourceStack),
      targetStack: structuredClone(sourceStack),
    };
  }

  // Destaca recado de uma pilha múltipla para nova pilha em espaço livre
  const check = validateNewStackPosition(placement.x, placement.y, state.stacks);
  if (!check.ok) {
    throw new Error(
      check.reason === 'OUT_OF_BOUNDS'
        ? 'Posição fora das margens válidas da cortiça.'
        : 'Esse espaço colide com outra pilha. Escolha um espaço livre ou aponte para o alfinete/borda.',
    );
  }

  sourceStack.notes.splice(noteIndex, 1);
  sourceStack.count = sourceStack.notes.length;

  const newStackId = crypto.randomUUID();
  const movedNote: NoteDTO = { ...note, stackId: newStackId };
  const newStack: StackDTO = {
    id: newStackId,
    x: check.x,
    y: check.y,
    pinColor: pickPinColor(newStackId),
    rotation: pickNoteRotation(newStackId),
    createdAt: Date.now(),
    count: 1,
    notes: [movedNote],
  };

  state.stacks.push(newStack);
  saveState(state);
  return {
    movedNote: structuredClone(movedNote),
    sourceStackId: sourceStack.id,
    sourceStack: structuredClone(sourceStack),
    targetStack: structuredClone(newStack),
  };
}

/**
 * Move uma pilha inteira (todos os recados juntos) no modo demo local.
 */
export function moveDemoStack(
  stackId: string,
  placement: NotePlacement,
): MoveStackResponseDTO {
  const state = loadState();
  const sourceIndex = state.stacks.findIndex((s) => s.id === stackId);
  if (sourceIndex === -1) {
    throw new Error('Pilha não encontrada.');
  }
  const sourceStack = state.stacks[sourceIndex];
  if (!sourceStack || sourceStack.notes.length === 0) {
    throw new Error('Pilha não encontrada.');
  }
  if (!sourceStack.notes.some((n) => n.isOwned)) {
    throw new Error('Você só pode mover pilhas que contenham um recado criado neste navegador.');
  }

  if (placement.kind === 'merge-stack') {
    if (placement.stackId === sourceStack.id) {
      throw new Error('Esta pilha já está nessa posição.');
    }
    const targetStack = state.stacks.find((s) => s.id === placement.stackId);
    if (!targetStack) {
      throw new Error('A pilha de destino não foi encontrada.');
    }

    const transferred = sourceStack.notes.map((n) => ({
      ...n,
      stackId: targetStack.id,
    }));
    targetStack.notes = [...transferred, ...targetStack.notes].sort(
      (a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id),
    );
    targetStack.count = targetStack.notes.length;

    state.stacks.splice(sourceIndex, 1);
    saveState(state);

    return {
      sourceStackId: sourceStack.id,
      targetStack: structuredClone(targetStack),
      merged: true,
    };
  }

  if (
    Math.abs(placement.x - sourceStack.x) < 12 &&
    Math.abs(placement.y - sourceStack.y) < 12
  ) {
    throw new Error('A pilha já está nessa posição.');
  }

  const otherStacks = state.stacks.filter((s) => s.id !== sourceStack.id);
  const check = validateNewStackPosition(placement.x, placement.y, otherStacks);
  if (!check.ok) {
    throw new Error(
      check.reason === 'OUT_OF_BOUNDS'
        ? 'Posição fora das margens válidas da cortiça.'
        : 'Esse espaço colide com outra pilha. Escolha um espaço livre ou empilhe sobre ela.',
    );
  }

  sourceStack.x = check.x;
  sourceStack.y = check.y;
  saveState(state);

  return {
    sourceStackId: sourceStack.id,
    targetStack: structuredClone(sourceStack),
    merged: false,
  };
}

export async function updateDemoNote(
  noteId: string,
  rawMessage: string,
  rawStyle: NoteStyle | undefined,
  imageAction: NoteImageUpdate,
): Promise<UpdateNoteResponseDTO> {
  const msgCheck = validateMessage(rawMessage);
  if (!msgCheck.ok) {
    throw new Error(msgCheck.errorMessage ?? 'Mensagem inválida.');
  }

  const state = loadState();
  const stack = state.stacks.find((s) => s.notes.some((n) => n.id === noteId));
  if (!stack) {
    throw new Error('Recado não encontrado.');
  }
  const note = stack.notes.find((n) => n.id === noteId);
  if (!note) {
    throw new Error('Recado não encontrado.');
  }
  if (!note.isOwned) {
    throw new Error('Você só pode editar recados criados neste navegador.');
  }

  let nextImageUrl = note.imageUrl;
  if (imageAction.kind === 'remove') {
    nextImageUrl = null;
  } else if (imageAction.kind === 'replace') {
    const bytes = new Uint8Array(await imageAction.file.arrayBuffer());
    const check = inspectRasterImage(bytes);
    if (!check.ok) {
      throw new Error(check.message);
    }
    nextImageUrl = await fileToDataUrl(imageAction.file);
  }

  note.message = msgCheck.normalized;
  note.style = normalizeNoteStyle(rawStyle, msgCheck.normalized);
  note.imageUrl = nextImageUrl;

  saveState(state);
  return {
    note: structuredClone(note),
    stack: structuredClone(stack),
  };
}

export function deleteDemoNote(noteId: string): DeleteNoteResponseDTO {
  const state = loadState();
  const stackIndex = state.stacks.findIndex((s) => s.notes.some((n) => n.id === noteId));
  if (stackIndex === -1) {
    throw new Error('Recado não encontrado.');
  }

  const stack = state.stacks[stackIndex];
  if (!stack) {
    throw new Error('Recado não encontrado.');
  }
  const noteIndex = stack.notes.findIndex((n) => n.id === noteId);
  const note = stack.notes[noteIndex];
  if (!note) {
    throw new Error('Recado não encontrado.');
  }
  if (!note.isOwned) {
    throw new Error('Você só pode remover recados criados por você.');
  }

  const stackSnapshot = structuredClone(stack);
  stack.notes.splice(noteIndex, 1);
  stack.count = stack.notes.length;

  let stackRemoved = false;
  if (stack.notes.length === 0) {
    state.stacks.splice(stackIndex, 1);
    stackRemoved = true;
  }

  const undoExpiresAt = Date.now() + DEMO_UNDO_WINDOW_MS;
  deletedCache.set(noteId, {
    note: structuredClone(note),
    stackSnapshot,
    stackWasRemoved: stackRemoved,
    undoExpiresAt,
  });

  saveState(state);
  return {
    deletedNoteId: noteId,
    stackId: stackSnapshot.id,
    stackRemoved,
    undoExpiresAt,
  };
}

export function undoDemoDeleteNote(noteId: string): UndoNoteResponseDTO {
  const record = deletedCache.get(noteId);
  if (!record) {
    throw new Error('Não há remoção pendente para desfazer.');
  }
  if (Date.now() > record.undoExpiresAt) {
    deletedCache.delete(noteId);
    throw new Error('O tempo para desfazer a remoção já expirou.');
  }

  const state = loadState();
  let targetStack = state.stacks.find((s) => s.id === record.stackSnapshot.id);

  if (!targetStack) {
    const check = validateNewStackPosition(
      record.stackSnapshot.x,
      record.stackSnapshot.y,
      state.stacks,
    );
    if (!check.ok) {
      throw new Error('O espaço original no mural já foi ocupado por outra pilha.');
    }
    targetStack = {
      ...structuredClone(record.stackSnapshot),
      notes: [structuredClone(record.note)],
      count: 1,
    };
    state.stacks.push(targetStack);
  } else {
    targetStack.notes.push(structuredClone(record.note));
    targetStack.notes.sort((a, b) => b.createdAt - a.createdAt);
    targetStack.count = targetStack.notes.length;
  }

  deletedCache.delete(noteId);
  saveState(state);

  return {
    restoredNote: structuredClone(record.note),
    stack: structuredClone(targetStack),
  };
}
