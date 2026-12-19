import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDemoNote,
  DEMO_STORAGE_KEY,
  listDemoStacks,
  moveDemoNote,
  moveDemoStack,
  resetDemoStoreMemory,
} from '../src/lib/demo-store';

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

const originalLocalStorage = globalThis.localStorage;
let storage: MemoryStorage;

beforeEach(() => {
  storage = new MemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  });
  resetDemoStoreMemory();
});

afterEach(() => {
  resetDemoStoreMemory();
  Object.defineProperty(globalThis, 'localStorage', {
    value: originalLocalStorage,
    configurable: true,
    writable: true,
  });
});

describe('demo-store (no illustrative examples, legacy migration, note moving)', () => {
  it('starts completely empty on fresh localStorage with zero illustrative sample notes', () => {
    const stacks = listDemoStacks();
    expect(stacks).toEqual([]);
  });

  it('migrates legacy cached illustrative seed notes out while preserving genuine user notes and images', () => {
    const legacyPayload = {
      stacks: [
        {
          id: 'demo-stack-1',
          x: 210,
          y: 205,
          pinColor: 'crimson',
          rotation: -1.6,
          createdAt: 1735689600000,
          count: 4,
          notes: [
            // Genuine user note stacked on top of old demo-stack-1 (with image!)
            {
              id: 'user-genuine-note-1',
              stackId: 'demo-stack-1',
              message: 'Exemplo ilustrativo escrito pelo próprio usuário',
              imageUrl: 'data:image/png;base64,AAAA',
              createdAt: 1735699999000,
              isOwned: true,
            },
            // Legacy seeded notes that must be removed
            {
              id: 'demo-note-1c',
              stackId: 'demo-stack-1',
              message: 'Valeu demais pela ajuda na entrega de hoje!',
              imageUrl: null,
              createdAt: 1735689603000,
              isOwned: false,
              isIllustrative: true,
            },
            {
              id: 'demo-note-1b',
              stackId: 'demo-stack-1',
              message: 'Old seed 1b without flag',
              imageUrl: null,
              createdAt: 1735689602000,
              isOwned: false,
            },
          ],
        },
        // Purely seeded stack -> must be dropped completely
        {
          id: 'demo-stack-2',
          x: 520,
          y: 245,
          pinColor: 'cobalt',
          rotation: 1.4,
          createdAt: 1735689604000,
          count: 1,
          notes: [
            {
              id: 'demo-note-2a',
              stackId: 'demo-stack-2',
              message: 'Old seed 2a',
              imageUrl: null,
              createdAt: 1735689605000,
              isOwned: false,
              isIllustrative: true,
            },
          ],
        },
        // Genuine user-created stack -> must be untouched
        {
          id: 'user-stack-99',
          x: 780,
          y: 350,
          pinColor: 'teal',
          rotation: 1.1,
          createdAt: 1735700000000,
          count: 1,
          notes: [
            {
              id: 'user-genuine-note-2',
              stackId: 'user-stack-99',
              message: 'Mandou muito bem no deploy!',
              imageUrl: null,
              createdAt: 1735700000000,
              isOwned: true,
            },
          ],
        },
      ],
    };

    storage.setItem(DEMO_STORAGE_KEY, JSON.stringify(legacyPayload));
    const stacks = listDemoStacks();

    expect(stacks).toHaveLength(2);
    const migratedStack1 = stacks.find((s) => s.id === 'demo-stack-1');
    expect(migratedStack1).toBeDefined();
    expect(migratedStack1?.count).toBe(1);
    expect(migratedStack1?.notes).toHaveLength(1);
    expect(migratedStack1?.notes[0]?.id).toBe('user-genuine-note-1');
    expect(migratedStack1?.notes[0]?.imageUrl).toBe('data:image/png;base64,AAAA');

    const userStack = stacks.find((s) => s.id === 'user-stack-99');
    expect(userStack?.notes[0]?.id).toBe('user-genuine-note-2');
    expect(stacks.find((s) => s.id === 'demo-stack-2')).toBeUndefined();
  });

  it('moves single note to vacant spot, detaches from multi-note stack, merges into another stack, and rejects no-op/self-stack', async () => {
    const first = await createDemoNote(
      'Primeiro recado',
      { kind: 'new-stack', x: 220, y: 220 },
      null,
    );
    const second = await createDemoNote(
      'Segundo recado',
      { kind: 'new-stack', x: 560, y: 220 },
      null,
    );

    // Reject no-op move to same spot
    expect(() =>
      moveDemoNote(first.note.id, { kind: 'new-stack', x: 220, y: 220 }),
    ).toThrow();

    // Reject self-stack
    expect(() =>
      moveDemoNote(first.note.id, {
        kind: 'merge-stack',
        stackId: first.stack.id,
        targetZone: 'pin',
      }),
    ).toThrow();

    // Move single-note stack to new vacant position (nudged cleanly)
    const movedSingle = moveDemoNote(first.note.id, {
      kind: 'new-stack',
      x: 260,
      y: 360,
    });
    expect(movedSingle.targetStack.id).toBe(first.stack.id);
    expect(movedSingle.targetStack.x).toBe(260);
    expect(movedSingle.targetStack.y).toBe(360);

    // Merge first note into second stack -> first stack cleaned up
    const merged = moveDemoNote(first.note.id, {
      kind: 'merge-stack',
      stackId: second.stack.id,
      targetZone: 'edge',
    });
    expect(merged.sourceStack).toBeNull();
    expect(merged.targetStack.count).toBe(2);
    expect(listDemoStacks()).toHaveLength(1);

    // Detach first note back out to its own vacant stack -> second stack keeps second note
    const detached = moveDemoNote(first.note.id, {
      kind: 'new-stack',
      x: 820,
      y: 380,
    });
    expect(detached.sourceStack?.count).toBe(1);
    expect(detached.sourceStack?.notes[0]?.id).toBe(second.note.id);
    expect(detached.targetStack.count).toBe(1);
    expect(detached.targetStack.notes[0]?.id).toBe(first.note.id);
    expect(detached.targetStack.x).toBe(820);
    expect(listDemoStacks()).toHaveLength(2);
  });

  it('moves an entire multi-note stack together to a new spot and merges all notes into another stack', async () => {
    const a1 = await createDemoNote('Nota A1', { kind: 'new-stack', x: 200, y: 200 }, null);
    await createDemoNote(
      'Nota A2',
      { kind: 'merge-stack', stackId: a1.stack.id, targetZone: 'pin' },
      null,
    );
    const b1 = await createDemoNote('Nota B1', { kind: 'new-stack', x: 760, y: 360 }, null);

    // Move entire stack A (2 notes) to a new vacant spot
    const moved = moveDemoStack(a1.stack.id, { kind: 'new-stack', x: 420, y: 260 });
    expect(moved.merged).toBe(false);
    expect(moved.targetStack.id).toBe(a1.stack.id);
    expect(moved.targetStack.x).toBe(420);
    expect(moved.targetStack.y).toBe(260);
    expect(moved.targetStack.count).toBe(2);
    expect(moved.targetStack.notes).toHaveLength(2);

    // Merge entire stack A (2 notes) onto stack B (1 note) -> stack B now has all 3 notes
    const merged = moveDemoStack(a1.stack.id, {
      kind: 'merge-stack',
      stackId: b1.stack.id,
      targetZone: 'edge',
    });
    expect(merged.merged).toBe(true);
    expect(merged.targetStack.id).toBe(b1.stack.id);
    expect(merged.targetStack.count).toBe(3);
    expect(merged.targetStack.notes).toHaveLength(3);
    expect(listDemoStacks()).toHaveLength(1);
  });
});
