import { prefersReducedMotion, subscribeReducedMotion } from './motion';
import type { Theme } from './theme';

export interface ThemeWaveOrigin {
  x: number;
  y: number;
  endRadius: number;
}

export interface ThemeTransitionOptions {
  nextTheme: Theme;
  triggerEl: HTMLElement | null;
  darkLayerEl: HTMLElement | null;
  onApplyTheme: (theme: Theme) => void;
  doc?: Document;
  win?: Pick<Window, 'innerWidth' | 'innerHeight'>;
}

interface ViewTransitionLike {
  ready: Promise<void>;
  finished: Promise<void>;
  skipTransition?: () => void;
}

type DocumentWithViewTransition = Document & {
  startViewTransition?: (updateCallback: () => void) => ViewTransitionLike;
};

const THEME_WAVE_DURATION_MS = 540;
const THEME_WAVE_EASING = 'cubic-bezier(0.16, 1, 0.3, 1)';

let activeViewTransition: ViewTransitionLike | null = null;
let activeFallbackAnim: Animation | null = null;
let activeDarkLayer: HTMLElement | null = null;
let activeRoot: HTMLElement | null = null;
let transitionSeq = 0;
let reducedMotionSubscribed = false;

export function computeThemeWaveOrigin(
  triggerEl: HTMLElement | null,
  viewportWidth: number,
  viewportHeight: number,
): ThemeWaveOrigin {
  const safeW = Math.max(1, viewportWidth);
  const safeH = Math.max(1, viewportHeight);

  let x = safeW - 36;
  let y = 32;

  if (triggerEl && typeof triggerEl.getBoundingClientRect === 'function') {
    const rect = triggerEl.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      x = rect.left + rect.width / 2;
      y = rect.top + rect.height / 2;
    }
  }

  const maxDx = Math.max(x, safeW - x);
  const maxDy = Math.max(y, safeH - y);
  const endRadius = Math.ceil(Math.hypot(maxDx, maxDy));

  return {
    x: Math.round(x),
    y: Math.round(y),
    endRadius,
  };
}

function cleanupTransitionState(): void {
  if (activeRoot) {
    activeRoot.classList.remove('is-theme-transitioning');
    activeRoot = null;
  }
  if (activeDarkLayer) {
    activeDarkLayer.classList.remove('is-revealing-light');
    activeDarkLayer = null;
  }
}

export function cancelActiveThemeTransition(): void {
  transitionSeq += 1;

  if (activeViewTransition) {
    try {
      activeViewTransition.skipTransition?.();
    } catch {
      // Transição já encerrada
    }
    activeViewTransition = null;
  }

  if (activeFallbackAnim) {
    try {
      activeFallbackAnim.cancel();
    } catch {
      // Animação já finalizada
    }
    activeFallbackAnim = null;
  }

  cleanupTransitionState();
}

function ensureReducedMotionSubscription(): void {
  if (reducedMotionSubscribed) return;
  reducedMotionSubscribed = true;
  subscribeReducedMotion((reduced) => {
    if (reduced) {
      cancelActiveThemeTransition();
    }
  });
}

/**
 * Executa a alternância entre tema claro e escuro com onda circular de luz/sombra
 * partindo do centro do botão de tema:
 * - Usa View Transitions API nativa quando disponível (varre parede, quadro e controles em uníssono).
 * - Faz fallback automático com clip-path na camada escura da parede em navegadores sem View Transitions.
 * - Aplica troca instantânea sem movimento quando `prefers-reduced-motion: reduce` estiver ativo.
 */
export function runThemeTransition(options: ThemeTransitionOptions): void {
  ensureReducedMotionSubscription();
  cancelActiveThemeTransition();

  const { nextTheme, triggerEl, darkLayerEl, onApplyTheme } = options;
  const doc = (options.doc ?? document) as DocumentWithViewTransition;
  const win = options.win ?? window;

  if (prefersReducedMotion()) {
    onApplyTheme(nextTheme);
    return;
  }

  const origin = computeThemeWaveOrigin(triggerEl, win.innerWidth, win.innerHeight);
  const root = doc.documentElement;
  const seq = ++transitionSeq;

  // Caminho A: View Transitions API nativa (onda circular sobre a cena inteira)
  if (
    typeof doc.startViewTransition === 'function' &&
    typeof root.animate === 'function'
  ) {
    activeRoot = root;
    root.classList.add('is-theme-transitioning');

    let transition: ViewTransitionLike;
    try {
      transition = doc.startViewTransition(() => {
        onApplyTheme(nextTheme);
      });
    } catch {
      cleanupTransitionState();
      onApplyTheme(nextTheme);
      return;
    }

    activeViewTransition = transition;

    void transition.ready
      .then(() => {
        if (seq !== transitionSeq || prefersReducedMotion()) return;
        root.animate(
          {
            clipPath: [
              `circle(0px at ${origin.x}px ${origin.y}px)`,
              `circle(${origin.endRadius}px at ${origin.x}px ${origin.y}px)`,
            ],
          },
          {
            duration: THEME_WAVE_DURATION_MS,
            easing: THEME_WAVE_EASING,
            pseudoElement: '::view-transition-new(root)',
          },
        );
      })
      .catch(() => {
        // Transição ignorada ou abortada pelo navegador
      });

    void transition.finished
      .catch(() => {
        // Ignora erro caso tenha sido interrompida por outro clique
      })
      .finally(() => {
        if (seq === transitionSeq) {
          activeViewTransition = null;
          cleanupTransitionState();
        }
      });

    return;
  }

  // Caminho B: Fallback cross-browser (onda circular na parede de chapisco + transições CSS na UI)
  if (darkLayerEl && typeof darkLayerEl.animate === 'function') {
    activeDarkLayer = darkLayerEl;

    if (nextTheme === 'dark') {
      onApplyTheme(nextTheme);
      const anim = darkLayerEl.animate(
        [
          { clipPath: `circle(0px at ${origin.x}px ${origin.y}px)`, opacity: 0.94 },
          { clipPath: `circle(${origin.endRadius}px at ${origin.x}px ${origin.y}px)`, opacity: 1 },
        ],
        {
          duration: THEME_WAVE_DURATION_MS,
          easing: THEME_WAVE_EASING,
        },
      );
      activeFallbackAnim = anim;
      const onDone = (): void => {
        if (seq === transitionSeq) {
          activeFallbackAnim = null;
          cleanupTransitionState();
        }
      };
      anim.addEventListener('finish', onDone, { once: true });
      anim.addEventListener('cancel', onDone, { once: true });
      return;
    }

    // Retornando ao tema claro: mantém a camada escura visível enquanto ela se recolhe para o botão
    darkLayerEl.classList.add('is-revealing-light');
    onApplyTheme(nextTheme);

    const anim = darkLayerEl.animate(
      [
        { clipPath: `circle(${origin.endRadius}px at ${origin.x}px ${origin.y}px)`, opacity: 1 },
        { clipPath: `circle(0px at ${origin.x}px ${origin.y}px)`, opacity: 0.94 },
      ],
      {
        duration: THEME_WAVE_DURATION_MS - 20,
        easing: THEME_WAVE_EASING,
      },
    );
    activeFallbackAnim = anim;
    const onDone = (): void => {
      if (seq === transitionSeq) {
        activeFallbackAnim = null;
        cleanupTransitionState();
      }
    };
    anim.addEventListener('finish', onDone, { once: true });
    anim.addEventListener('cancel', onDone, { once: true });
    return;
  }

  // Fallback final sem Web Animations API
  onApplyTheme(nextTheme);
}
