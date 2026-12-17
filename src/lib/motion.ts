type MotionListener = (reduced: boolean) => void;

const listeners = new Set<MotionListener>();
let initialized = false;
let currentReduced = false;

function syncAttribute(reduced: boolean): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.reducedMotion = reduced ? 'true' : 'false';
  }
}

export function initReducedMotionWatcher(): void {
  if (initialized || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return;
  }
  initialized = true;
  const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
  currentReduced = mq.matches;
  syncAttribute(currentReduced);

  const onChange = (event: MediaQueryListEvent): void => {
    currentReduced = event.matches;
    syncAttribute(currentReduced);
    for (const listener of listeners) {
      listener(currentReduced);
    }
  };

  if (typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', onChange);
  }
}

export function prefersReducedMotion(): boolean {
  if (!initialized) {
    initReducedMotionWatcher();
  }
  return currentReduced;
}

export function subscribeReducedMotion(listener: MotionListener): () => void {
  initReducedMotionWatcher();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
