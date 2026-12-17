export type Theme = 'light' | 'dark';

const THEME_STORAGE_KEY = 'mandou-bem-theme';

function readSavedTheme(): Theme | null {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    return saved === 'light' || saved === 'dark' ? saved : null;
  } catch {
    return null;
  }
}

function saveTheme(theme: Theme): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Storage indisponível (navegação privada / sandbox) — falha silenciosa
  }
}

export function getSystemTheme(): Theme {
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  ) {
    return 'dark';
  }
  return 'light';
}

export function getCurrentTheme(): Theme {
  const attr = document.documentElement.dataset.theme;
  if (attr === 'light' || attr === 'dark') {
    return attr;
  }
  return readSavedTheme() ?? getSystemTheme();
}

export function applyTheme(theme: Theme, persist = true): void {
  document.documentElement.dataset.theme = theme;
  if (persist) {
    saveTheme(theme);
  }
}

export function toggleTheme(): Theme {
  const next: Theme = getCurrentTheme() === 'dark' ? 'light' : 'dark';
  applyTheme(next, true);
  return next;
}

/**
 * Retorna o caminho do logotipo oficial CT Junior adequado ao fundo da barra de interface.
 * Nunca recolorimos o SVG via CSS.
 */
export function getLogoSrcForTheme(theme: Theme): string {
  return theme === 'dark'
    ? '/assets/Logo_CT_Simples_Branca.svg'
    : '/assets/Logo_CT_Simples_Verde.svg';
}

export function getNextThemeActionLabel(current: Theme): string {
  return current === 'dark' ? 'Ativar tema claro' : 'Ativar tema escuro';
}
