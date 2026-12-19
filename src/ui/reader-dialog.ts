import { clearChildren, el, renderFormattedNoteText } from '../lib/dom';
import { playPaperFlipSound } from '../lib/sound';
import { getNotePaperColor } from '../shared/text-rules';
import type { NoteDTO, StackDTO } from '../shared/types';
import {
  createCloseIcon,
  createEditPencilIcon,
  createMoveIcon,
  createNextIcon,
  createPrevIcon,
  createTrashIcon,
} from './icons';

export interface ReaderDialogOptions {
  onRequestDeleteNote: (note: NoteDTO, isLastInStack: boolean) => Promise<boolean>;
  onRequestMoveNote: (note: NoteDTO, stack: StackDTO) => void;
  onRequestMoveStack?: (stack: StackDTO) => void;
  onRequestEditNote: (note: NoteDTO, stack: StackDTO, trigger: HTMLElement | null) => void;
}

export class ReaderDialog {
  readonly element: HTMLDialogElement;
  readonly confirmDialog: HTMLDialogElement;

  private readonly bodyEl: HTMLDivElement;
  private readonly footerEl: HTMLDivElement;
  private readonly titleEl: HTMLHeadingElement;

  private readonly confirmDescEl: HTMLParagraphElement;
  private readonly confirmActionBtn: HTMLButtonElement;
  private readonly confirmCancelBtn: HTMLButtonElement;

  private stack: StackDTO | null = null;
  private currentIndex = 0;
  private slideDir: 'next' | 'prev' | null = null;
  private returnFocusTo: HTMLElement | null = null;
  private pendingDeleteNote: NoteDTO | null = null;
  private readonly options: ReaderDialogOptions;

  constructor(options: ReaderDialogOptions) {
    this.options = options;

    this.titleEl = el('h2', { class: 'dialog-title', id: 'reader-dialog-title' }, [
      'Recado',
    ]);
    const closeBtn = el(
      'button',
      {
        type: 'button',
        class: 'ui-icon-btn',
        'aria-label': 'Fechar leitura do recado',
      },
      [createCloseIcon()],
    );

    this.bodyEl = el('div', { class: 'dialog-body' });
    this.footerEl = el('div', { class: 'dialog-footer' });

    this.element = el(
      'dialog',
      {
        class: 'mb-dialog',
        'aria-labelledby': 'reader-dialog-title',
      },
      [
        el('div', { class: 'dialog-header' }, [this.titleEl, closeBtn]),
        this.bodyEl,
        this.footerEl,
      ],
    );

    // Diálogo nativo de confirmação de remoção
    this.confirmDescEl = el('p', { style: 'margin: 0; line-height: 1.5;' });
    this.confirmCancelBtn = el('button', { type: 'button', class: 'ui-btn' }, [
      'Manter recado',
    ]);
    this.confirmActionBtn = el(
      'button',
      { type: 'button', class: 'ui-btn ui-btn--danger' },
      ['Remover'],
    );
    const confirmCloseBtn = el(
      'button',
      {
        type: 'button',
        class: 'ui-icon-btn',
        'aria-label': 'Cancelar remoção',
      },
      [createCloseIcon()],
    );

    this.confirmDialog = el(
      'dialog',
      {
        class: 'mb-dialog mb-dialog--confirm',
        'aria-labelledby': 'confirm-delete-title',
      },
      [
        el('div', { class: 'dialog-header' }, [
          el('h2', { class: 'dialog-title', id: 'confirm-delete-title' }, [
            'Remover este recado?',
          ]),
          confirmCloseBtn,
        ]),
        el('div', { class: 'dialog-body' }, [this.confirmDescEl]),
        el('div', { class: 'dialog-footer' }, [
          this.confirmCancelBtn,
          this.confirmActionBtn,
        ]),
      ],
    );

    closeBtn.addEventListener('click', () => this.close());
    this.element.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.close();
    });
    this.element.addEventListener('click', (event) => {
      if (event.target === this.element) {
        this.close();
      }
    });

    this.element.addEventListener('keydown', (event) => {
      if (!this.stack || this.stack.notes.length <= 1) return;
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        this.step(1);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        this.step(-1);
      }
    });

    const closeConfirm = () => {
      this.pendingDeleteNote = null;
      if (this.confirmDialog.open) {
        this.confirmDialog.close();
      }
    };

    confirmCloseBtn.addEventListener('click', closeConfirm);
    this.confirmCancelBtn.addEventListener('click', closeConfirm);
    this.confirmDialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      closeConfirm();
    });
    this.confirmDialog.addEventListener('click', (event) => {
      if (event.target === this.confirmDialog) {
        closeConfirm();
      }
    });

    this.confirmActionBtn.addEventListener('click', () => {
      void this.executeConfirmedDelete();
    });
  }

  open(stack: StackDTO, trigger: HTMLElement | null): void {
    this.stack = stack;
    this.currentIndex = 0;
    this.slideDir = null;
    this.returnFocusTo = trigger;
    this.renderCurrent();
    if (!this.element.open) {
      this.element.showModal();
    }
  }

  updateStack(stack: StackDTO | null): void {
    if (!this.element.open) return;
    if (!stack || stack.notes.length === 0) {
      this.close();
      return;
    }
    this.stack = stack;
    this.currentIndex = Math.min(this.currentIndex, stack.notes.length - 1);
    this.renderCurrent();
  }

  close(): void {
    if (this.confirmDialog.open) {
      this.confirmDialog.close();
    }
    if (this.element.open) {
      this.element.close();
    }
    this.stack = null;
    if (this.returnFocusTo && document.contains(this.returnFocusTo)) {
      this.returnFocusTo.focus();
    }
  }

  private step(delta: number): void {
    if (!this.stack) return;
    const next = this.currentIndex + delta;
    if (next < 0 || next >= this.stack.notes.length) return;
    this.slideDir = delta > 0 ? 'next' : 'prev';
    this.currentIndex = next;
    playPaperFlipSound();
    this.renderCurrent();
  }

  private renderCurrent(): void {
    clearChildren(this.bodyEl);
    clearChildren(this.footerEl);

    if (!this.stack || this.stack.notes.length === 0) return;
    const note = this.stack.notes[this.currentIndex];
    if (!note) return;

    const total = this.stack.notes.length;
    this.titleEl.textContent =
      total > 1 ? `Pilha (${this.currentIndex + 1} de ${total})` : 'Recado';

    const fullTextEl = el('p', { class: 'full-note-text' });
    renderFormattedNoteText(fullTextEl, note.message, note.style);

    const sheetChildren: Node[] = [
      el('span', {
        class: 'stack-pin',
        'data-pin-color': this.stack.pinColor,
        'aria-hidden': 'true',
      }),
      fullTextEl,
    ];

    if (note.imageUrl) {
      const img = el('img', {
        src: note.imageUrl,
        alt: 'Imagem anexada ao recado',
        class: 'full-note-image',
      });
      img.addEventListener('error', () => {
        img.alt = 'Não foi possível carregar a imagem anexada.';
      });
      sheetChildren.push(el('div', { class: 'full-note-image-wrap' }, [img]));
    }

    const sheetAttrs: Record<string, string | boolean | undefined> = {
      class: 'full-note-sheet',
      'data-note-paper': getNotePaperColor(note.style),
    };
    if (this.slideDir) {
      sheetAttrs['data-slide-dir'] = this.slideDir;
    }
    this.bodyEl.appendChild(el('div', sheetAttrs, sheetChildren));

    if (total > 1) {
      const prevBtn = el(
        'button',
        {
          type: 'button',
          class: 'ui-btn',
          disabled: this.currentIndex === 0,
        },
        [createPrevIcon(), 'Anterior'],
      );
      const nextBtn = el(
        'button',
        {
          type: 'button',
          class: 'ui-btn',
          disabled: this.currentIndex === total - 1,
        },
        ['Próximo', createNextIcon()],
      );

      prevBtn.addEventListener('click', () => this.step(-1));
      nextBtn.addEventListener('click', () => this.step(1));

      this.bodyEl.appendChild(
        el('div', { class: 'stack-nav-bar' }, [
          prevBtn,
          el('span', { class: 'stack-nav-meta' }, [
            this.currentIndex === 0
              ? `Frente da pilha · ${this.currentIndex + 1}/${total}`
              : `Camada oculta · ${this.currentIndex + 1}/${total}`,
          ]),
          nextBtn,
        ]),
      );
    }

    // Ações de editar, mover e remover exibidas SOMENTE para recados de autoria deste navegador
    if (note.isOwned) {
      const currentStack = this.stack;
      const returnTrigger = this.returnFocusTo;
      const editBtn = el(
        'button',
        {
          type: 'button',
          class: 'ui-btn ui-btn--primary',
        },
        [createEditPencilIcon(16), 'Editar recado'],
      );
      editBtn.addEventListener('click', () => {
        if (this.element.open) {
          this.element.close();
        }
        this.stack = null;
        this.options.onRequestEditNote(note, currentStack, returnTrigger);
      });
      this.footerEl.appendChild(editBtn);

      const moveBtn = el(
        'button',
        {
          type: 'button',
          class: 'ui-btn',
        },
        [createMoveIcon(18), 'Mover recado'],
      );
      moveBtn.addEventListener('click', () => {
        if (this.element.open) {
          this.element.close();
        }
        this.stack = null;
        this.options.onRequestMoveNote(note, currentStack);
      });
      this.footerEl.appendChild(moveBtn);

      const removeBtn = el(
        'button',
        {
          type: 'button',
          class: 'ui-btn ui-btn--danger',
        },
        [createTrashIcon(), 'Remover recado'],
      );
      removeBtn.addEventListener('click', () => {
        this.openDeleteConfirm(note, total === 1);
      });
      this.footerEl.appendChild(removeBtn);
    }

    const canMoveStack =
      total > 1 &&
      Boolean(this.options.onRequestMoveStack) &&
      this.stack.notes.some((n) => n.isOwned);
    if (canMoveStack) {
      const currentStack = this.stack;
      const moveStackBtn = el(
        'button',
        {
          type: 'button',
          class: 'ui-btn',
        },
        [createMoveIcon(18), 'Mover pilha'],
      );
      moveStackBtn.addEventListener('click', () => {
        if (this.element.open) {
          this.element.close();
        }
        this.stack = null;
        this.options.onRequestMoveStack?.(currentStack);
      });
      this.footerEl.appendChild(moveStackBtn);
    }

    const closeFooterBtn = el('button', { type: 'button', class: 'ui-btn' }, ['Fechar']);
    closeFooterBtn.addEventListener('click', () => this.close());
    this.footerEl.appendChild(closeFooterBtn);
  }

  private openDeleteConfirm(note: NoteDTO, isLastInStack: boolean): void {
    this.pendingDeleteNote = note;
    this.confirmDescEl.textContent = isLastInStack
      ? 'Este é o último recado desta pilha. Ao remover, a pilha também sairá do mural. Você poderá desfazer por alguns segundos.'
      : 'O recado será removido desta pilha e o próximo recado aparecerá na frente. Você poderá desfazer por alguns segundos.';
    this.confirmActionBtn.disabled = false;
    this.confirmDialog.showModal();
    this.confirmCancelBtn.focus();
  }

  private async executeConfirmedDelete(): Promise<void> {
    const note = this.pendingDeleteNote;
    if (!note || !this.stack) return;
    const isLast = this.stack.notes.length === 1;
    this.confirmActionBtn.disabled = true;

    const ok = await this.options.onRequestDeleteNote(note, isLast);
    this.confirmActionBtn.disabled = false;
    this.pendingDeleteNote = null;

    if (this.confirmDialog.open) {
      this.confirmDialog.close();
    }
    if (ok && isLast) {
      this.close();
    }
  }
}
