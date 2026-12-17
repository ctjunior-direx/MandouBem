import { describe, expect, it } from 'vitest';
import { buildPresentationQueue } from '../src/shared/presentation-order';
import type { NoteDTO, StackDTO } from '../src/shared/types';

function makeNote(id: string, stackId: string, createdAt: number): NoteDTO {
  return {
    id,
    stackId,
    message: `Mensagem ${id}`,
    imageUrl: null,
    createdAt,
    isOwned: false,
  };
}

describe('presentation-order', () => {
  it('interleaves hidden notes round-robin across stacks first, then front notes, with zero repeats', () => {
    // A[front, h1, h2], B[front, h1], C[front]
    // Expected: A.h1, B.h1, A.h2, A.front, B.front, C.front
    const stacks: StackDTO[] = [
      {
        id: 'A',
        x: 200,
        y: 200,
        pinColor: 'crimson',
        rotation: -1.2,
        createdAt: 1,
        count: 3,
        notes: [
          makeNote('A-front', 'A', 300),
          makeNote('A-h1', 'A', 200),
          makeNote('A-h2', 'A', 100),
        ],
      },
      {
        id: 'B',
        x: 500,
        y: 200,
        pinColor: 'cobalt',
        rotation: 1.1,
        createdAt: 2,
        count: 2,
        notes: [
          makeNote('B-front', 'B', 250),
          makeNote('B-h1', 'B', 150),
        ],
      },
      {
        id: 'C',
        x: 800,
        y: 200,
        pinColor: 'emerald',
        rotation: -0.9,
        createdAt: 3,
        count: 1,
        notes: [makeNote('C-front', 'C', 180)],
      },
    ];

    const queue = buildPresentationQueue(stacks);
    expect(queue.map((s) => s.note.id)).toEqual([
      'A-h1',
      'B-h1',
      'A-h2',
      'A-front',
      'B-front',
      'C-front',
    ]);

    // Hidden flags and no repeats
    expect(queue.slice(0, 3).every((s) => s.isHiddenLayer)).toBe(true);
    expect(queue.slice(3).every((s) => !s.isHiddenLayer)).toBe(true);
    expect(new Set(queue.map((s) => s.note.id)).size).toBe(queue.length);
  });

  it('returns empty queue for empty board and handles single-note stacks cleanly', () => {
    expect(buildPresentationQueue([])).toEqual([]);

    const singleStacks: StackDTO[] = [
      {
        id: 'S1',
        x: 200,
        y: 200,
        pinColor: 'amber',
        rotation: 1.0,
        createdAt: 1,
        count: 1,
        notes: [makeNote('N1', 'S1', 10)],
      },
      {
        id: 'S2',
        x: 500,
        y: 200,
        pinColor: 'teal',
        rotation: -1.0,
        createdAt: 2,
        count: 1,
        notes: [makeNote('N2', 'S2', 20)],
      },
    ];

    const queue = buildPresentationQueue(singleStacks);
    expect(queue.map((s) => s.note.id)).toEqual(['N1', 'N2']);
    expect(queue.every((s) => !s.isHiddenLayer)).toBe(true);
  });
});
