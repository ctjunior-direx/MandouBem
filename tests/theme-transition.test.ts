import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const motionMock = vi.hoisted(() => ({
  reduced: false,
  listeners: new Set<(reduced: boolean) => void>(),
}));

vi.mock('../src/lib/motion', () => ({
  prefersReducedMotion: () => motionMock.reduced,
  subscribeReducedMotion: (listener: (reduced: boolean) => void) => {
    motionMock.listeners.add(listener);
    return () => {
      motionMock.listeners.delete(listener);
    };
  },
}));

import {
  cancelActiveThemeTransition,
  computeThemeWaveOrigin,
  runThemeTransition,
} from '../src/lib/theme-transition';

class FakeClassList {
  private readonly set = new Set<string>();
  add(name: string): void {
    this.set.add(name);
  }
  remove(name: string): void {
    this.set.delete(name);
  }
  contains(name: string): boolean {
    return this.set.has(name);
  }
}

interface FakeAnimRecord {
  keyframes: unknown;
  options: unknown;
  cancelled: boolean;
  finish: () => void;
}

function createFakeElement(rect?: { left: number; top: number; width: number; height: number }) {
  const classList = new FakeClassList();
  const animations: FakeAnimRecord[] = [];

  const el = {
    classList,
    animations,
    getBoundingClientRect() {
      return (
        rect ?? {
          left: 1360,
          top: 16,
          width: 44,
          height: 44,
        }
      );
    },
    animate(keyframes: unknown, options: unknown) {
      const listeners = new Map<string, Array<() => void>>();
      const rec: FakeAnimRecord = {
        keyframes,
        options,
        cancelled: false,
        finish() {
          for (const cb of listeners.get('finish') ?? []) cb();
        },
      };
      animations.push(rec);
      return {
        addEventListener(type: string, cb: () => void) {
          const arr = listeners.get(type) ?? [];
          arr.push(cb);
          listeners.set(type, arr);
        },
        cancel() {
          rec.cancelled = true;
          for (const cb of listeners.get('cancel') ?? []) cb();
        },
      } as unknown as Animation;
    },
  };

  return el;
}

describe('theme-transition', () => {
  beforeEach(() => {
    motionMock.reduced = false;
    cancelActiveThemeTransition();
  });

  afterEach(() => {
    cancelActiveThemeTransition();
  });

  it('calcula origem no centro do botão e raio suficiente até o canto mais distante', () => {
    const trigger = createFakeElement({ left: 1360, top: 20, width: 44, height: 44 });
    const origin = computeThemeWaveOrigin(trigger as unknown as HTMLElement, 1440, 900);

    expect(origin.x).toBe(1382);
    expect(origin.y).toBe(42);
    expect(origin.endRadius).toBe(Math.ceil(Math.hypot(1382, 858)));
  });

  it('aplica tema imediatamente sem animações quando prefers-reduced-motion está ativo', () => {
    motionMock.reduced = true;
    const root = createFakeElement();
    const darkLayer = createFakeElement();
    const trigger = createFakeElement();
    const startViewTransition = vi.fn();
    const onApplyTheme = vi.fn();

    runThemeTransition({
      nextTheme: 'dark',
      triggerEl: trigger as unknown as HTMLElement,
      darkLayerEl: darkLayer as unknown as HTMLElement,
      onApplyTheme,
      doc: {
        documentElement: root,
        startViewTransition,
      } as unknown as Document,
      win: { innerWidth: 1440, innerHeight: 900 },
    });

    expect(onApplyTheme).toHaveBeenCalledWith('dark');
    expect(startViewTransition).not.toHaveBeenCalled();
    expect(root.animations).toHaveLength(0);
    expect(darkLayer.animations).toHaveLength(0);
  });

  it('usa View Transitions API nativa com clip-path circular partindo do botão', async () => {
    const root = createFakeElement();
    const darkLayer = createFakeElement();
    const trigger = createFakeElement({ left: 1360, top: 20, width: 44, height: 44 });
    const onApplyTheme = vi.fn();

    let resolveReady!: () => void;
    let resolveFinished!: () => void;
    const skipTransition = vi.fn();

    const startViewTransition = vi.fn((cb: () => void) => {
      cb();
      return {
        ready: new Promise<void>((r) => {
          resolveReady = r;
        }),
        finished: new Promise<void>((r) => {
          resolveFinished = r;
        }),
        skipTransition,
      };
    });

    runThemeTransition({
      nextTheme: 'dark',
      triggerEl: trigger as unknown as HTMLElement,
      darkLayerEl: darkLayer as unknown as HTMLElement,
      onApplyTheme,
      doc: {
        documentElement: root,
        startViewTransition,
      } as unknown as Document,
      win: { innerWidth: 1440, innerHeight: 900 },
    });

    expect(startViewTransition).toHaveBeenCalledTimes(1);
    expect(onApplyTheme).toHaveBeenCalledWith('dark');
    expect(root.classList.contains('is-theme-transitioning')).toBe(true);

    resolveReady();
    await Promise.resolve();

    expect(root.animations).toHaveLength(1);
    const anim = root.animations[0];
    expect(anim?.options).toMatchObject({
      pseudoElement: '::view-transition-new(root)',
      easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
    });
    expect(anim?.keyframes).toMatchObject({
      clipPath: [
        'circle(0px at 1382px 42px)',
        `circle(${Math.ceil(Math.hypot(1382, 858))}px at 1382px 42px)`,
      ],
    });

    resolveFinished();
    await Promise.resolve();
    await Promise.resolve();
    expect(root.classList.contains('is-theme-transitioning')).toBe(false);
  });

  it('usa fallback na camada escura da parede quando View Transitions não existe', () => {
    const root = createFakeElement();
    const darkLayer = createFakeElement();
    const trigger = createFakeElement({ left: 1360, top: 20, width: 44, height: 44 });
    const onApplyTheme = vi.fn();

    // Claro -> Escuro (expande a camada escura)
    runThemeTransition({
      nextTheme: 'dark',
      triggerEl: trigger as unknown as HTMLElement,
      darkLayerEl: darkLayer as unknown as HTMLElement,
      onApplyTheme,
      doc: { documentElement: root } as unknown as Document,
      win: { innerWidth: 1440, innerHeight: 900 },
    });

    expect(onApplyTheme).toHaveBeenCalledWith('dark');
    expect(darkLayer.animations).toHaveLength(1);
    expect(darkLayer.classList.contains('is-revealing-light')).toBe(false);

    // Escuro -> Claro (mantém camada escura visível enquanto contrai de volta para o botão)
    runThemeTransition({
      nextTheme: 'light',
      triggerEl: trigger as unknown as HTMLElement,
      darkLayerEl: darkLayer as unknown as HTMLElement,
      onApplyTheme,
      doc: { documentElement: root } as unknown as Document,
      win: { innerWidth: 1440, innerHeight: 900 },
    });

    expect(onApplyTheme).toHaveBeenCalledWith('light');
    expect(darkLayer.classList.contains('is-revealing-light')).toBe(true);
    expect(darkLayer.animations[0]?.cancelled).toBe(true);
    expect(darkLayer.animations).toHaveLength(2);

    darkLayer.animations[1]?.finish();
    expect(darkLayer.classList.contains('is-revealing-light')).toBe(false);
  });

  it('interrompe imediatamente a transição em andamento se reduced-motion for ativado em runtime', () => {
    const root = createFakeElement();
    const darkLayer = createFakeElement();
    const trigger = createFakeElement();
    const onApplyTheme = vi.fn();

    runThemeTransition({
      nextTheme: 'light',
      triggerEl: trigger as unknown as HTMLElement,
      darkLayerEl: darkLayer as unknown as HTMLElement,
      onApplyTheme,
      doc: { documentElement: root } as unknown as Document,
      win: { innerWidth: 1440, innerHeight: 900 },
    });

    expect(darkLayer.classList.contains('is-revealing-light')).toBe(true);

    // Simula usuário ativando prefers-reduced-motion em runtime
    motionMock.reduced = true;
    for (const listener of motionMock.listeners) {
      listener(true);
    }

    expect(darkLayer.animations[0]?.cancelled).toBe(true);
    expect(darkLayer.classList.contains('is-revealing-light')).toBe(false);
  });
});
