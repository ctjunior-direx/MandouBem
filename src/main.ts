import './styles/main.css';

import { BoardApiClient } from './lib/api';
import { clearChildren, el } from './lib/dom';
import { initReducedMotionWatcher, prefersReducedMotion } from './lib/motion';
import {
  isSoundMuted,
  playPaperRemoveSound,
  playSoftClickSound,
  playThemeSwitchSound,
  toggleSoundMuted,
} from './lib/sound';
import {
  applyTheme,
  getCurrentTheme,
  getLogoSrcForTheme,
  getNextThemeActionLabel,
  type Theme,
} from './lib/theme';
import { runThemeTransition } from './lib/theme-transition';
import type {
  AppRuntimeMode,
  CreateNotePlacement,
  DraftNote,
  NoteDTO,
  NotePlacement,
  StackDTO,
} from './shared/types';
import { BoardView } from './ui/board-view';
import { EditorDialog } from './ui/editor-dialog';
import {
  createAnimatedThemeIcon,
  createPresentationIcon,
  createSoundOffIcon,
  createSoundOnIcon,
  createWritePaperPencilIcon,
} from './ui/icons';
import { PresentationDialog } from './ui/presentation-dialog';
import { ReaderDialog } from './ui/reader-dialog';
import { UndoToast } from './ui/undo-toast';

initReducedMotionWatcher();

const appRoot = document.getElementById('app');
if (!appRoot) {
  throw new Error('Elemento #app não encontrado.');
}

const api = new BoardApiClient();
let stacks: StackDTO[] = [];
let runtimeMode: AppRuntimeMode = 'remote';
let activeDraft: DraftNote | null = null;

// --- Cabeçalho com adesivos dourados "Mandou Bem" da CT em destaque no topo ---
const initialTheme = getCurrentTheme();

const logoImg = el('img', {
  src: getLogoSrcForTheme('light'),
  alt: 'CT Junior',
  class: 'ct-logo',
  width: '34',
  height: '36',
});

const modeBadge = el('span', {
  class: 'mode-badge',
  hidden: true,
});

const wallDarkLayer = el('div', {
  class: 'wall-dark-layer',
  'aria-hidden': 'true',
});

const initialMuted = isSoundMuted();
const soundBtn = el(
  'button',
  {
    type: 'button',
    class: 'sound-toggle',
    'aria-label': initialMuted ? 'Ativar sons táteis' : 'Silenciar sons táteis',
    'aria-pressed': String(initialMuted),
    title: initialMuted ? 'Ativar sons' : 'Silenciar sons',
  },
  [initialMuted ? createSoundOffIcon() : createSoundOnIcon()],
);

function syncSoundChrome(): void {
  const muted = isSoundMuted();
  const label = muted ? 'Ativar sons táteis' : 'Silenciar sons táteis';
  soundBtn.setAttribute('aria-label', label);
  soundBtn.setAttribute('title', muted ? 'Ativar sons' : 'Silenciar sons');
  soundBtn.setAttribute('aria-pressed', String(muted));
  clearChildren(soundBtn);
  soundBtn.appendChild(muted ? createSoundOffIcon() : createSoundOnIcon());
}

soundBtn.addEventListener('click', () => {
  const muted = toggleSoundMuted();
  syncSoundChrome();
  if (!muted) {
    playSoftClickSound();
  }
});

const themeBtn = el(
  'button',
  {
    type: 'button',
    class: 'theme-toggle',
    'aria-label': getNextThemeActionLabel(initialTheme),
    title: getNextThemeActionLabel(initialTheme),
    'data-theme-state': initialTheme,
  },
  [createAnimatedThemeIcon()],
);

function syncThemeChrome(theme: Theme): void {
  const label = getNextThemeActionLabel(theme);
  themeBtn.setAttribute('aria-label', label);
  themeBtn.setAttribute('title', label);
  themeBtn.dataset.themeState = theme;
}

themeBtn.addEventListener('animationend', () => {
  themeBtn.classList.remove('is-pulsing');
});

themeBtn.addEventListener('click', () => {
  const nextTheme: Theme = getCurrentTheme() === 'dark' ? 'light' : 'dark';
  playThemeSwitchSound(nextTheme);

  runThemeTransition({
    nextTheme,
    triggerEl: themeBtn,
    darkLayerEl: wallDarkLayer,
    onApplyTheme(theme) {
      applyTheme(theme, true);
      syncThemeChrome(theme);
    },
  });

  if (!prefersReducedMotion()) {
    themeBtn.classList.remove('is-pulsing');
    void themeBtn.offsetWidth;
    themeBtn.classList.add('is-pulsing');
  }
});

// Letras adesivas douradas metálicas individuais para "Mandou Bem" (leve inclinação artesanal, sem exagero lúdico)
const STICKER_TITLE_WORDS = ['Mandou', 'Bem'];
const STICKER_ANGLES = [-1.1, 0.7, -0.5, 0.9, -0.6, 0.8, -1.0, 0.6, -0.7];
const stickerWordNodes: Node[] = [];
let letterIdx = 0;
for (const word of STICKER_TITLE_WORDS) {
  const letters: Node[] = [];
  for (const ch of word) {
    const angle = STICKER_ANGLES[letterIdx % STICKER_ANGLES.length] ?? 0;
    const span = el(
      'span',
      {
        class: 'sticker-letter',
        'data-ch': ch,
        'aria-hidden': 'true',
      },
      [ch],
    );
    span.style.setProperty('--letter-rot', `${angle}deg`);
    span.style.setProperty('--letter-idx', String(letterIdx));
    letters.push(span);
    letterIdx += 1;
  }
  stickerWordNodes.push(el('span', { class: 'sticker-word' }, letters));
}

const brandStickers = el('div', { class: 'brand-stickers' }, [
  el('span', { class: 'sticker-ct-badge' }, [logoImg]),
  el('h1', { class: 'site-title-stickers', 'aria-label': 'Mandou Bem — CT Junior' }, [
    el('span', { class: 'sr-only' }, ['Mandou Bem']),
    ...stickerWordNodes,
  ]),
]);

const header = el('header', { class: 'site-chrome' }, [
  el('div', { class: 'chrome-spacer', 'aria-hidden': 'true' }),
  brandStickers,
  el('div', { class: 'chrome-actions' }, [modeBadge, soundBtn, themeBtn]),
]);

// --- Controles inferiores: exatamente dois botões de ícone (sem CTA textual) ---
const writeBtn = el(
  'button',
  {
    type: 'button',
    class: 'dock-icon-btn dock-icon-btn--write',
    'aria-label': 'Escrever novo recado',
    'aria-describedby': 'tooltip-write',
  },
  [createWritePaperPencilIcon()],
);

const writeTooltip = el(
  'span',
  { id: 'tooltip-write', class: 'dock-tooltip', role: 'tooltip' },
  ['Escrever recado (N)'],
);

const writeWrap = el('div', { class: 'dock-control-wrap' }, [writeBtn, writeTooltip]);

const presentBtn = el(
  'button',
  {
    type: 'button',
    class: 'dock-icon-btn dock-icon-btn--present',
    'aria-label': 'Iniciar apresentação de recados',
    'aria-describedby': 'tooltip-present',
  },
  [createPresentationIcon()],
);

const presentTooltip = el(
  'span',
  { id: 'tooltip-present', class: 'dock-tooltip', role: 'tooltip' },
  ['Apresentação (P)'],
);

const presentWrap = el('div', { class: 'dock-control-wrap' }, [
  presentBtn,
  presentTooltip,
]);

// Permite dispensar tooltips com Esc (WCAG 1.4.13)
for (const wrap of [writeWrap, presentWrap]) {
  wrap.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      wrap.classList.add('tooltip-dismissed');
    }
  });
  wrap.addEventListener('pointerleave', () => {
    wrap.classList.remove('tooltip-dismissed');
  });
  wrap.addEventListener('focusout', () => {
    wrap.classList.remove('tooltip-dismissed');
  });
}

const dock = el(
  'nav',
  {
    class: 'board-controls-dock',
    'aria-label': 'Ações do mural',
  },
  [writeWrap, presentWrap],
);

// --- Modais nativos e Toast ---
const editorDialog = new EditorDialog({
  onStartPlacement(draft) {
    activeDraft = draft;
    boardView.startPlacement(draft);
  },
  async onSaveEdit(payload) {
    const updated = await api.updateNote(
      payload.noteId,
      payload.message,
      payload.style,
      payload.imageAction,
    );
    stacks = stacks.map((s) => (s.id === updated.stack.id ? updated.stack : s));
    boardView.setStacks(stacks);
    boardView.playRevealAnimation(updated.stack.id);
    boardView.focusStack(updated.stack.id);
  },
  onCancelDraft() {
    // Rascunho preservado se o usuário quiser reabrir, ou limpo apenas ao salvar
  },
});

const readerDialog = new ReaderDialog({
  onRequestEditNote(note: NoteDTO, _stack: StackDTO, trigger: HTMLElement | null) {
    if (runtimeMode === 'unconfigured-production') return;
    editorDialog.openForEdit(note, trigger);
  },
  onRequestMoveNote(note: NoteDTO, stack: StackDTO) {
    if (runtimeMode === 'unconfigured-production') return;
    boardView.startMoveNote(note, stack);
  },
  onRequestMoveStack(stack: StackDTO) {
    if (runtimeMode === 'unconfigured-production') return;
    boardView.startMoveStack(stack);
  },
  async onRequestDeleteNote(note: NoteDTO, isLastInStack: boolean): Promise<boolean> {
    try {
      const result = await api.deleteNote(note.id);
      playPaperRemoveSound();
      if (isLastInStack) {
        await boardView.playRemoveStackAnimation(result.stackId);
        stacks = stacks.filter((s) => s.id !== result.stackId);
      } else {
        stacks = stacks.map((s) => {
          if (s.id !== result.stackId) return s;
          const remaining = s.notes.filter((n) => n.id !== note.id);
          return { ...s, notes: remaining, count: remaining.length };
        });
      }

      boardView.setStacks(stacks);
      if (!isLastInStack) {
        boardView.playRevealAnimation(result.stackId);
        const updatedStack = stacks.find((s) => s.id === result.stackId) ?? null;
        readerDialog.updateStack(updatedStack);
      }
      undoToast.show(result.deletedNoteId, result.undoExpiresAt);
      return true;
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Não foi possível remover o recado.';
      boardView.setBoardError(msg);
      window.setTimeout(() => boardView.setBoardError(null), 5000);
      return false;
    }
  },
});

const presentationDialog = new PresentationDialog();

const undoToast = new UndoToast({
  async onUndo(noteId: string) {
    try {
      const restored = await api.undoDeleteNote(noteId);
      const exists = stacks.some((s) => s.id === restored.stack.id);
      if (exists) {
        stacks = stacks.map((s) =>
          s.id === restored.stack.id ? restored.stack : s,
        );
      } else {
        stacks = [...stacks, restored.stack];
      }
      boardView.setStacks(stacks);
      boardView.playPlacedAnimation(restored.stack.id);
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Não foi possível desfazer a remoção.';
      boardView.setBoardError(msg);
      window.setTimeout(() => boardView.setBoardError(null), 5000);
    }
  },
});

const boardView = new BoardView({
  onOpenStack(stack, trigger) {
    const latest = stacks.find((s) => s.id === stack.id) ?? stack;
    readerDialog.open(latest, trigger);
  },
  async onCommitPlacement(placement: CreateNotePlacement) {
    if (!activeDraft) return;
    try {
      const created = await api.createNote(
        activeDraft.message,
        placement,
        activeDraft.imageFile,
        activeDraft.style,
      );

      const exists = stacks.some((s) => s.id === created.stack.id);
      if (exists) {
        stacks = stacks.map((s) =>
          s.id === created.stack.id ? created.stack : s,
        );
      } else {
        stacks = [...stacks, created.stack];
      }

      activeDraft = null;
      editorDialog.resetDraft();
      boardView.exitPlacement();
      boardView.setStacks(stacks);
      // Animação de colocação + confete sutil dispara somente após confirmação do servidor
      boardView.playPlacedAnimation(created.stack.id, { celebrate: true });
      writeBtn.focus();
    } catch (err) {
      // Nunca perde o texto nem a imagem selecionada em caso de falha!
      const msg =
        err instanceof Error
          ? err.message
          : 'Falha ao salvar o recado. Seu rascunho foi mantido.';
      boardView.showPlacementError(msg);
    }
  },
  async onCommitMove(note: NoteDTO, placement: NotePlacement) {
    try {
      const moved = await api.moveNote(note.id, placement);

      const nextStacks: StackDTO[] = [];
      let updatedTarget = false;
      for (const s of stacks) {
        if (s.id === moved.sourceStackId) {
          if (moved.sourceStack) {
            if (moved.sourceStack.id === moved.targetStack.id) {
              nextStacks.push(moved.targetStack);
              updatedTarget = true;
            } else {
              nextStacks.push(moved.sourceStack);
            }
          }
          continue;
        }
        if (s.id === moved.targetStack.id) {
          nextStacks.push(moved.targetStack);
          updatedTarget = true;
          continue;
        }
        nextStacks.push(s);
      }

      if (!updatedTarget) {
        nextStacks.push(moved.targetStack);
      }

      stacks = nextStacks;
      boardView.exitPlacement();
      boardView.setStacks(stacks);
      boardView.playPlacedAnimation(moved.targetStack.id);
      if (moved.sourceStack && moved.sourceStack.id !== moved.targetStack.id) {
        boardView.playRevealAnimation(moved.sourceStack.id);
      }
      boardView.focusStack(moved.targetStack.id);
    } catch (err) {
      // Em caso de erro, mantém a posição e conteúdo originais intactos
      const msg =
        err instanceof Error
          ? err.message
          : 'Falha ao mover o recado. A posição original foi mantida.';
      boardView.showPlacementError(msg);
    }
  },
  async onCommitMoveStack(stack: StackDTO, placement: NotePlacement) {
    try {
      const moved = await api.moveStack(stack.id, placement);

      const nextStacks: StackDTO[] = [];
      let updatedTarget = false;
      for (const s of stacks) {
        if (s.id === moved.sourceStackId) {
          if (!moved.merged) {
            nextStacks.push(moved.targetStack);
            updatedTarget = true;
          }
          continue;
        }
        if (s.id === moved.targetStack.id) {
          nextStacks.push(moved.targetStack);
          updatedTarget = true;
          continue;
        }
        nextStacks.push(s);
      }

      if (!updatedTarget) {
        nextStacks.push(moved.targetStack);
      }

      stacks = nextStacks;
      boardView.exitPlacement();
      boardView.setStacks(stacks);
      boardView.playPlacedAnimation(moved.targetStack.id);
      boardView.focusStack(moved.targetStack.id);
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Não foi possível mover a pilha. A posição original foi mantida.';
      boardView.showPlacementError(msg);
    }
  },
  onReturnToEditor(draft) {
    activeDraft = draft;
    editorDialog.open(writeBtn, draft);
  },
});

writeBtn.addEventListener('click', () => {
  if (runtimeMode === 'unconfigured-production') return;
  editorDialog.open(writeBtn, activeDraft ?? undefined);
});

presentBtn.addEventListener('click', () => {
  presentationDialog.open(stacks, presentBtn);
});

// Atalhos globais de teclado: N (novo recado) e P (modo apresentação)
window.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.repeat) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;

  // Ignora quando qualquer modal estiver aberto ou em modo de colocação/arraste
  if (
    editorDialog.element.open ||
    readerDialog.element.open ||
    readerDialog.confirmDialog.open ||
    presentationDialog.element.open ||
    boardView.isSessionActive()
  ) {
    return;
  }

  // Ignora quando o foco está em campo editável
  const target = event.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  ) {
    return;
  }

  const key = event.key.toLowerCase();
  if (key === 'n') {
    if (runtimeMode === 'unconfigured-production') return;
    event.preventDefault();
    editorDialog.open(writeBtn, activeDraft ?? undefined);
  } else if (key === 'p') {
    event.preventDefault();
    presentationDialog.open(stacks, presentBtn);
  }
});

// --- Montagem da cena física ---
const mainStage = el('main', { class: 'scene-main' }, [
  boardView.bannerElement,
  boardView.frameElement,
  dock,
]);

const wallStage = el('div', { class: 'wall-stage' }, [
  wallDarkLayer,
  header,
  mainStage,
  editorDialog.element,
  readerDialog.element,
  readerDialog.confirmDialog,
  presentationDialog.element,
  undoToast.element,
]);

appRoot.appendChild(wallStage);

// Iluminação ambiente sutil responsiva ao ponteiro (desativada em reduced-motion ou touch)
if (
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(pointer: fine)').matches
) {
  let lightRaf: number | null = null;
  let pendingX = 24;
  let pendingY = 12;

  wallStage.addEventListener(
    'pointermove',
    (e) => {
      if (prefersReducedMotion()) return;
      const w = window.innerWidth || 1;
      const h = window.innerHeight || 1;
      // Suaviza o deslocamento ao redor do ponto de luz natural superior-esquerdo
      pendingX = 14 + (e.clientX / w) * 42;
      pendingY = 6 + (e.clientY / h) * 32;
      if (lightRaf !== null) return;
      lightRaf = window.requestAnimationFrame(() => {
        lightRaf = null;
        wallStage.style.setProperty('--light-x', `${pendingX.toFixed(1)}%`);
        wallStage.style.setProperty('--light-y', `${pendingY.toFixed(1)}%`);
      });
    },
    { passive: true },
  );
}

// --- Inicialização do estado do mural ---
async function bootstrap(): Promise<void> {
  boardView.setLoading(true);
  const state = await api.loadBoard();
  runtimeMode = state.runtimeMode;
  stacks = state.stacks;

  editorDialog.setMediaEnabled(state.mediaConfigured);

  if (runtimeMode === 'demo-local') {
    modeBadge.hidden = false;
    modeBadge.dataset.status = 'attention';
    modeBadge.textContent = 'Demo local · salvo só neste navegador';
    modeBadge.title =
      'Modo demonstração local: backend compartilhado não configurado. Seus recados ficam salvos apenas neste navegador.';
  } else if (runtimeMode === 'unconfigured-production') {
    modeBadge.hidden = false;
    modeBadge.dataset.status = 'critical';
    modeBadge.textContent = 'Servidor não configurado';
    writeBtn.disabled = true;
  } else {
    modeBadge.hidden = true;
  }

  boardView.setLoading(false);
  boardView.setBoardError(state.errorMessage);
  boardView.setStacks(stacks);
}

void bootstrap();
