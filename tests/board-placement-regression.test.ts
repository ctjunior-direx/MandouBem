import { afterEach, describe, expect, it } from 'vitest';
import type {
  CreateNotePlacement,
  DraftNote,
  NoteDTO,
  NotePlacement,
  StackDTO,
} from '../src/shared/types';

/**
 * Minimal deterministic DOM shim for testing BoardView compact/spatial placement,
 * pin/edge vs invalid paper body semantics, removal of auto-place button,
 * and cross-breakpoint resize resync without external browser dependencies.
 */
class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  textContent = '';

  appendChild<T extends FakeNode>(child: T): T {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  append(...nodes: Array<FakeNode | string>): void {
    for (const n of nodes) {
      if (typeof n === 'string') {
        const t = new FakeNode();
        t.textContent = n;
        this.appendChild(t);
      } else {
        this.appendChild(n);
      }
    }
  }

  removeChild<T extends FakeNode>(child: T): T {
    this.childNodes = this.childNodes.filter((c) => c !== child);
    child.parentNode = null;
    return child;
  }

  remove(): void {
    this.parentNode?.removeChild(this);
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  contains(target: FakeNode | null): boolean {
    if (!target) return false;
    if (target === this) return true;
    return this.childNodes.some((c) => c.contains(target));
  }
}

class FakeElement extends FakeNode {
  readonly tagName: string;
  attributes = new Map<string, string>();
  dataset: Record<string, string | undefined> = {};
  hidden = false;
  style = {
    props: new Map<string, string>(),
    left: '',
    top: '',
    setProperty: (k: string, v: string) => {
      this.style.props.set(k, v);
    },
  };
  private listeners = new Map<string, Array<(e: unknown) => void>>();
  private classes = new Set<string>();
  classList = {
    add: (...names: string[]) => {
      for (const n of names) this.classes.add(n);
    },
    remove: (...names: string[]) => {
      for (const n of names) this.classes.delete(n);
    },
    contains: (name: string) => this.classes.has(name),
  };

  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === 'class') {
      this.classes = new Set(value.split(/\s+/).filter(Boolean));
    } else if (name.startsWith('data-')) {
      const camel = name
        .slice(5)
        .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = value;
    } else if (name === 'hidden') {
      this.hidden = true;
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === 'hidden') this.hidden = false;
  }

  addEventListener(type: string, cb: (e: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const list = this.listeners.get(type) ?? [];
    for (const cb of list) {
      cb({
        preventDefault() {},
        stopPropagation() {},
        ...event,
      });
    }
  }

  focus(): void {
    setFakeActiveElement(this);
  }

  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    return { left: 0, top: 0, width: 1000, height: 625 };
  }

  getAllText(): string {
    const parts: string[] = [];
    if (this.textContent) parts.push(this.textContent);
    for (const child of this.childNodes) {
      if (child instanceof FakeElement) {
        parts.push(child.getAllText());
      } else if (child.textContent) {
        parts.push(child.textContent);
      }
    }
    return parts.join(' ').trim();
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    for (const child of this.childNodes) {
      if (child instanceof FakeElement) {
        if (predicate(child)) out.push(child);
        out.push(...child.findAll(predicate));
      }
    }
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const selectors = selector.split(',').map((s) => s.trim());
    return this.findAll((el) =>
      selectors.some((sel) => {
        if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
        return el.tagName === sel.toUpperCase();
      }),
    );
  }
}

let fakeActiveElement: FakeElement | null = null;
function setFakeActiveElement(el: FakeElement | null): void {
  fakeActiveElement = el;
}
const originalWindow = globalThis.window;
const originalDocument = globalThis.document;

function installFakeDom(compactInitially: boolean) {
  let isCompact = compactInitially;
  const winListeners = new Map<string, Array<(e: unknown) => void>>();
  const body = new FakeElement('body');
  const rootEl = new FakeElement('html');
  fakeActiveElement = null;

  const fakeDoc = {
    documentElement: rootEl,
    body,
    get activeElement() {
      return fakeActiveElement;
    },
    contains(node: FakeNode | null) {
      return body.contains(node);
    },
    createElement(tag: string) {
      return new FakeElement(tag);
    },
    createElementNS(_ns: string, tag: string) {
      return new FakeElement(tag);
    },
    createTextNode(text: string) {
      const node = new FakeNode();
      node.textContent = text;
      return node;
    },
    elementFromPoint() {
      return null;
    },
  };

  const fakeWin = {
    matchMedia(query: string) {
      return {
        matches: query.includes('max-width: 767px') ? isCompact : false,
        addEventListener() {},
      };
    },
    addEventListener(type: string, cb: (e: unknown) => void) {
      const list = winListeners.get(type) ?? [];
      list.push(cb);
      winListeners.set(type, list);
    },
    removeEventListener(type: string, cb: (e: unknown) => void) {
      const list = winListeners.get(type) ?? [];
      winListeners.set(
        type,
        list.filter((fn) => fn !== cb),
      );
    },
    setTimeout,
    clearTimeout,
    trigger(type: string, event: Record<string, unknown> = {}) {
      for (const cb of winListeners.get(type) ?? []) {
        cb({ preventDefault() {}, ...event });
      }
    },
    setCompact(next: boolean) {
      isCompact = next;
    },
  };

  Object.defineProperty(globalThis, 'document', {
    value: fakeDoc,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'window', {
    value: fakeWin,
    configurable: true,
    writable: true,
  });

  return { fakeDoc, fakeWin, body };
}

afterEach(() => {
  Object.defineProperty(globalThis, 'window', {
    value: originalWindow,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'document', {
    value: originalDocument,
    configurable: true,
    writable: true,
  });
});

const SAMPLE_STACKS: StackDTO[] = [
  {
    id: 'stack-1',
    x: 210,
    y: 205,
    pinColor: 'crimson',
    rotation: -1.4,
    createdAt: 1000,
    count: 2,
    notes: [
      {
        id: 'note-1b',
        stackId: 'stack-1',
        message: 'Recado da frente',
        imageUrl: null,
        createdAt: 2000,
        isOwned: true,
      },
      {
        id: 'note-1a',
        stackId: 'stack-1',
        message: 'Recado oculto',
        imageUrl: null,
        createdAt: 1000,
        isOwned: false,
      },
    ],
  },
];

describe('BoardView placement regressions (compact body invalid, no auto-place CTA, resize resync)', () => {
  it('allows direct paper-body merge in compact mode, exposes dedicated pin/edge & selectable vacant slots, and has no auto-place CTA', async () => {
    const { body } = installFakeDom(true);
    const { BoardView } = await import('../src/ui/board-view');

    const committed: CreateNotePlacement[] = [];
    const returnedDrafts: DraftNote[] = [];

    const view = new BoardView({
      onOpenStack() {},
      async onCommitPlacement(placement) {
        committed.push(placement);
      },
      async onCommitMove() {},
      onReturnToEditor(draft) {
        returnedDrafts.push(draft);
      },
    });

    body.appendChild(view.bannerElement as unknown as FakeNode);
    body.appendChild(view.frameElement as unknown as FakeNode);

    view.setLoading(false);
    view.setStacks(SAMPLE_STACKS);

    const draft: DraftNote = {
      message: 'Rascunho importante',
      imageFile: null,
      imagePreviewUrl: null,
    };
    view.startPlacement(draft);

    // No 'Colocar em espaço livre' auto-place button anywhere
    const bannerEl = view.bannerElement as unknown as FakeElement;
    expect(bannerEl.getAllText()).not.toContain('Colocar em espaço livre');

    // Clicking paper body of an existing note now merges directly into that stack
    const boardEl = view.boardElement as unknown as FakeElement;
    const mergeBodies = boardEl.findAll((el) =>
      el.classList.contains('note-paper-merge-target'),
    );
    expect(mergeBodies).toHaveLength(1);
    mergeBodies[0]?.dispatch('click');
    expect(committed).toEqual([
      { kind: 'merge-stack', stackId: 'stack-1', targetZone: 'edge' },
    ]);

    // Dedicated edge target commits merge-stack with targetZone: 'edge'
    committed.length = 0;
    view.exitPlacement();
    view.startPlacement(draft);
    const edgeTargets = boardEl.findAll((el) =>
      el.classList.contains('stack-edge-target'),
    );
    expect(edgeTargets).toHaveLength(1);
    edgeTargets[0]?.dispatch('click');
    expect(committed).toEqual([
      { kind: 'merge-stack', stackId: 'stack-1', targetZone: 'edge' },
    ]);

    // Dedicated pin target commits merge-stack with targetZone: 'pin'
    committed.length = 0;
    view.exitPlacement();
    view.startPlacement(draft);
    const pinTargets = boardEl.findAll((el) =>
      el.classList.contains('stack-pin-target'),
    );
    expect(pinTargets).toHaveLength(1);
    pinTargets[0]?.dispatch('click');
    expect(committed).toEqual([
      { kind: 'merge-stack', stackId: 'stack-1', targetZone: 'pin' },
    ]);

    // Explicit user-selected vacant cork slot commits that exact canonical (x, y)
    committed.length = 0;
    view.exitPlacement();
    view.startPlacement(draft);
    const vacantSlots = boardEl.findAll((el) =>
      el.classList.contains('cork-vacant-slot'),
    );
    expect(vacantSlots.length).toBeGreaterThanOrEqual(2);
    const chosen = vacantSlots[1];
    expect(chosen).toBeDefined();
    if (!chosen) return;
    const expectedX = Number(chosen.dataset.vacantX);
    const expectedY = Number(chosen.dataset.vacantY);
    chosen.dispatch('click');
    expect(committed).toEqual([{ kind: 'new-stack', x: expectedX, y: expectedY }]);
  });

  it('resyncs placement banner, board, focus, and retains draft cleanly when resizing across 768px breakpoint', async () => {
    const { fakeWin, body } = installFakeDom(false); // Starts in desktop/spatial mode
    const { BoardView } = await import('../src/ui/board-view');

    const returnedDrafts: DraftNote[] = [];
    const view = new BoardView({
      onOpenStack() {},
      async onCommitPlacement() {},
      async onCommitMove() {},
      onReturnToEditor(draft) {
        returnedDrafts.push(draft);
      },
    });

    body.appendChild(view.bannerElement as unknown as FakeNode);
    body.appendChild(view.frameElement as unknown as FakeNode);

    view.setLoading(false);
    view.setStacks(SAMPLE_STACKS);

    const draft: DraftNote = {
      message: 'Preservar no resize',
      imageFile: null,
      imagePreviewUrl: null,
    };
    view.startPlacement(draft);

    const boardEl = view.boardElement as unknown as FakeElement;
    const bannerEl = view.bannerElement as unknown as FakeElement;
    expect(boardEl.getAttribute('tabindex')).toBe('0');
    expect(boardEl.findAll((el) => el.classList.contains('placement-ghost'))).toHaveLength(1);

    // Resize down to mobile (< 768px) while placing
    fakeWin.setCompact(true);
    fakeWin.trigger('resize');

    expect(view.isPlacing()).toBe(true);
    expect(boardEl.getAttribute('tabindex')).toBeNull();
    expect(boardEl.findAll((el) => el.classList.contains('cork-vacant-slot')).length).toBeGreaterThan(0);
    expect(boardEl.findAll((el) => el.classList.contains('stack-pin-target'))).toHaveLength(1);
    expect(bannerEl.getAllText()).toContain('toque em um espaço livre');
    expect(fakeActiveElement).not.toBeNull();
    expect(body.contains(fakeActiveElement)).toBe(true);

    // Resize back up to desktop (>= 768px) while still placing
    fakeWin.setCompact(false);
    fakeWin.trigger('resize');

    expect(view.isPlacing()).toBe(true);
    expect(boardEl.getAttribute('tabindex')).toBe('0');
    expect(boardEl.findAll((el) => el.classList.contains('placement-ghost'))).toHaveLength(1);
    expect(bannerEl.getAllText()).toContain('Setas movem');
    expect(fakeActiveElement).toBe(boardEl);

    // Escape still returns exact intact draft to editor
    fakeWin.trigger('keydown', { key: 'Escape' });
    expect(view.isPlacing()).toBe(false);
    expect(returnedDrafts).toEqual([draft]);
  });

  it('supports board front drag-lift for owned notes without conflicting with click-to-open, blocks self-stack in move mode, and ignores drag on non-owned notes', async () => {
    const { fakeWin, body } = installFakeDom(false);
    const { BoardView } = await import('../src/ui/board-view');

    const openedStacks: string[] = [];
    const movedCommits: Array<{ note: NoteDTO; placement: NotePlacement }> = [];

    const twoStacks: StackDTO[] = [
      ...SAMPLE_STACKS,
      {
        id: 'stack-other',
        x: 620,
        y: 340,
        pinColor: 'cobalt',
        rotation: 1.2,
        createdAt: 3000,
        count: 1,
        notes: [
          {
            id: 'note-stranger',
            stackId: 'stack-other',
            message: 'Recado de outra pessoa',
            imageUrl: null,
            createdAt: 3000,
            isOwned: false,
          },
        ],
      },
    ];

    const view = new BoardView({
      onOpenStack(stack) {
        openedStacks.push(stack.id);
      },
      async onCommitPlacement() {},
      async onCommitMove(note, placement) {
        movedCommits.push({ note, placement });
      },
      onReturnToEditor() {},
    });

    body.appendChild(view.bannerElement as unknown as FakeNode);
    body.appendChild(view.frameElement as unknown as FakeNode);
    view.setLoading(false);
    view.setStacks(twoStacks);

    const boardEl = view.boardElement as unknown as FakeElement;
    const triggers = boardEl.findAll((el) =>
      el.classList.contains('note-stack-trigger'),
    );
    expect(triggers).toHaveLength(2);

    // 1) Normal click (< 8px drag) on owned note opens reader cleanly without entering move mode
    const ownedTrigger = triggers[0];
    const strangerTrigger = triggers[1];
    expect(ownedTrigger).toBeDefined();
    expect(strangerTrigger).toBeDefined();
    if (!ownedTrigger || !strangerTrigger) return;
    ownedTrigger.dispatch('pointerdown', {
      button: 0,
      pointerType: 'mouse',
      clientX: 100,
      clientY: 100,
    });
    fakeWin.trigger('pointermove', { clientX: 102, clientY: 101 });
    fakeWin.trigger('pointerup');
    ownedTrigger.dispatch('click');
    expect(openedStacks).toEqual(['stack-1']);
    expect(view.isPlacing()).toBe(false);

    // 2) Drag >= 8px on non-owned note does NOT enter move mode
    strangerTrigger.dispatch('pointerdown', {
      button: 0,
      pointerType: 'mouse',
      clientX: 200,
      clientY: 200,
    });
    fakeWin.trigger('pointermove', { clientX: 240, clientY: 240 });
    expect(view.isPlacing()).toBe(false);
    fakeWin.trigger('pointerup');

    // 3) Drag >= 8px on owned multi-note stack enters move-stack mode cleanly without opening reader
    openedStacks.length = 0;
    ownedTrigger.dispatch('pointerdown', {
      button: 0,
      pointerType: 'mouse',
      clientX: 100,
      clientY: 100,
    });
    fakeWin.trigger('pointermove', { clientX: 130, clientY: 120 });
    expect(view.isPlacing()).toBe(true);
    expect(view.getPlacementMode()).toBe('move-stack');
    expect(openedStacks).toEqual([]);

    // Switch to compact mode while moving -> source stack has NO merge targets, other stack has pin/edge targets
    fakeWin.setCompact(true);
    fakeWin.trigger('resize');
    const pinTargets = boardEl.findAll((el) =>
      el.classList.contains('stack-pin-target'),
    );
    expect(pinTargets).toHaveLength(1);
    expect(pinTargets[0]?.dataset.mergeStackId).toBe('stack-other');

    // Clicking other stack's pin target commits move into stack-other
    pinTargets[0]?.dispatch('click');
    expect(movedCommits).toHaveLength(1);
    expect(movedCommits[0]?.note.id).toBe('note-1b');
    expect(movedCommits[0]?.placement).toEqual({
      kind: 'merge-stack',
      stackId: 'stack-other',
      targetZone: 'pin',
    });
  });

  it('renders note formatting attributes, direct photo thumbnails on cards, and properly wrapped placement ghost', async () => {
    const { body } = installFakeDom(false);
    const { BoardView } = await import('../src/ui/board-view');

    const view = new BoardView({
      onOpenStack() {},
      async onCommitPlacement() {},
      async onCommitMove() {},
      onReturnToEditor() {},
    });

    body.appendChild(view.bannerElement as unknown as FakeNode);
    body.appendChild(view.frameElement as unknown as FakeNode);
    view.setLoading(false);
    view.setStacks([
      {
        id: 'stack-styled',
        x: 320,
        y: 260,
        pinColor: 'teal',
        rotation: 1.1,
        createdAt: 4000,
        count: 1,
        notes: [
          {
            id: 'note-styled',
            stackId: 'stack-styled',
            message: 'Recado estilizado com foto!',
            style: {
              bold: true,
              italic: true,
              underline: false,
              color: 'teal',
              size: 'lg',
              align: 'center',
            },
            imageUrl: 'data:image/png;base64,iVBORw0KGgo=',
            createdAt: 4000,
            isOwned: true,
          },
        ],
      },
    ]);

    const boardEl = view.boardElement as unknown as FakeElement;
    const photos = boardEl.findAll((el) => el.classList.contains('note-card-photo'));
    expect(photos).toHaveLength(1);
    expect(photos[0]?.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');

    const preview = boardEl.findAll((el) => el.classList.contains('note-preview-text'))[0];
    expect(preview?.getAttribute('data-note-bold')).toBe('true');
    expect(preview?.getAttribute('data-note-italic')).toBe('true');
    expect(preview?.getAttribute('data-note-color')).toBe('teal');
    expect(preview?.getAttribute('data-note-size')).toBe('lg');
    expect(preview?.getAttribute('data-note-align')).toBe('center');

    // Placement ghost wraps paper inside .placement-ghost-paper and displays draft photo & style
    view.startPlacement({
      message: 'Novo com foto',
      style: {
        bold: true,
        italic: false,
        underline: true,
        color: 'orange',
        size: 'sm',
        align: 'left',
      },
      imageFile: null,
      imagePreviewUrl: 'blob:preview-1',
    });

    const ghostPaper = boardEl.findAll((el) =>
      el.classList.contains('placement-ghost-paper'),
    );
    expect(ghostPaper).toHaveLength(1);
    const ghostPhotos = ghostPaper[0]?.findAll((el) =>
      el.classList.contains('note-card-photo'),
    );
    expect(ghostPhotos).toHaveLength(1);
    expect(ghostPhotos?.[0]?.getAttribute('src')).toBe('blob:preview-1');
    const ghostText = ghostPaper[0]?.findAll((el) =>
      el.classList.contains('note-preview-text'),
    )[0];
    expect(ghostText?.getAttribute('data-note-color')).toBe('orange');
    expect(ghostText?.getAttribute('data-note-underline')).toBe('true');
    expect(ghostText?.getAttribute('data-note-size')).toBe('sm');
  });
});
