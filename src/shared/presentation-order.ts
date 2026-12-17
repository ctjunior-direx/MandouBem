import type { NoteDTO, StackDTO } from './types';

export interface PresentationSlide {
  note: NoteDTO;
  stackId: string;
  stackTotal: number;
  positionInStack: number; // 1-based (1 = frente)
  isHiddenLayer: boolean;
}

/**
 * Monta a fila finita determinística do modo apresentação:
 * 1. Prioriza recados ocultos intercalados em round-robin entre pilhas:
 *    Ex.: A[front, h1, h2], B[front, h1], C[front]
 *      -> A.h1, B.h1, A.h2, A.front, B.front, C.front
 * 2. Depois apresenta os recados da frente de cada pilha.
 * 3. Garante zero repetições na sessão (snapshot imutável).
 */
export function buildPresentationQueue(stacks: readonly StackDTO[]): PresentationSlide[] {
  const seenNoteIds = new Set<string>();
  const queue: PresentationSlide[] = [];

  // Fase 1: recados ocultos (índice >= 1 em cada pilha), intercalados por camada entre pilhas
  let maxHiddenDepth = 0;
  for (const stack of stacks) {
    const hiddenCount = Math.max(0, stack.notes.length - 1);
    if (hiddenCount > maxHiddenDepth) {
      maxHiddenDepth = hiddenCount;
    }
  }

  for (let hiddenIndex = 1; hiddenIndex <= maxHiddenDepth; hiddenIndex += 1) {
    for (const stack of stacks) {
      const note = stack.notes[hiddenIndex];
      if (!note || seenNoteIds.has(note.id)) {
        continue;
      }
      seenNoteIds.add(note.id);
      queue.push({
        note,
        stackId: stack.id,
        stackTotal: stack.notes.length,
        positionInStack: hiddenIndex + 1,
        isHiddenLayer: true,
      });
    }
  }

  // Fase 2: recados da frente (índice 0 de cada pilha)
  for (const stack of stacks) {
    const front = stack.notes[0];
    if (!front || seenNoteIds.has(front.id)) {
      continue;
    }
    seenNoteIds.add(front.id);
    queue.push({
      note: front,
      stackId: stack.id,
      stackTotal: stack.notes.length,
      positionInStack: 1,
      isHiddenLayer: false,
    });
  }

  return queue;
}
