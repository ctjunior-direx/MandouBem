import { clearChildren, el } from '../lib/dom';

export interface UndoToastOptions {
  onUndo: (noteId: string) => Promise<void>;
}

export class UndoToast {
  readonly element: HTMLDivElement;
  private hideTimer: number | null = null;
  private activeNoteId: string | null = null;
  private readonly options: UndoToastOptions;

  constructor(options: UndoToastOptions) {
    this.options = options;
    this.element = el('div', {
      class: 'undo-toast',
      role: 'status',
      'aria-live': 'polite',
      hidden: true,
    });
  }

  show(noteId: string, undoExpiresAt: number): void {
    this.clearTimer();
    this.activeNoteId = noteId;
    clearChildren(this.element);

    const text = el('p', { class: 'undo-toast-text' }, ['Recado removido.']);
    const undoBtn = el(
      'button',
      { type: 'button', class: 'ui-btn ui-btn--primary' },
      ['Desfazer'],
    );
    const dismissBtn = el(
      'button',
      { type: 'button', class: 'ui-btn', 'aria-label': 'Fechar aviso de remoção' },
      ['Fechar'],
    );

    undoBtn.addEventListener('click', () => {
      const targetId = this.activeNoteId;
      if (!targetId) return;
      undoBtn.disabled = true;
      void this.options.onUndo(targetId).finally(() => {
        this.hide();
      });
    });

    dismissBtn.addEventListener('click', () => this.hide());

    const remainingMs = Math.max(2000, undoExpiresAt - Date.now());
    const progressBar = el('span', {
      class: 'undo-toast-progress',
      'aria-hidden': 'true',
    });
    progressBar.style.setProperty('--undo-duration', `${remainingMs}ms`);

    this.element.append(text, undoBtn, dismissBtn, progressBar);
    this.element.hidden = false;

    this.hideTimer = window.setTimeout(() => {
      this.hide();
    }, remainingMs);
  }

  hide(): void {
    this.clearTimer();
    this.activeNoteId = null;
    this.element.hidden = true;
    clearChildren(this.element);
  }

  private clearTimer(): void {
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }
}
