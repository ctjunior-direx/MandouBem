import { clearChildren, el, renderFormattedNoteText } from '../lib/dom';
import { subscribeReducedMotion } from '../lib/motion';
import { playPaperFlipSound } from '../lib/sound';
import {
  buildPresentationQueue,
  type PresentationSlide,
} from '../shared/presentation-order';
import { getNotePaperColor } from '../shared/text-rules';
import type { PinColor, StackDTO } from '../shared/types';
import {
  createCloseIcon,
  createFullscreenEnterIcon,
  createFullscreenExitIcon,
  createNextIcon,
  createPauseIcon,
  createPlayIcon,
  createPrevIcon,
} from './icons';

const INTERVAL_OPTIONS_MS = [4000, 6000, 8000, 12000] as const;

export class PresentationDialog {
  readonly element: HTMLDialogElement;

  private readonly bodyEl: HTMLDivElement;
  private readonly footerEl: HTMLDivElement;
  private readonly titleEl: HTMLHeadingElement;
  private readonly fullscreenBtn: HTMLButtonElement;
  private isImmersiveFallback = false;

  private queue: PresentationSlide[] = [];
  private pinColorByStack = new Map<string, PinColor>();
  private index = 0;
  private slideDir: 'next' | 'prev' | null = null;
  private isPlaying = false;
  private intervalMs: number = 6000;
  private timerId: number | null = null;
  private returnFocusTo: HTMLElement | null = null;

  constructor() {
    this.titleEl = el(
      'h2',
      { class: 'dialog-title', id: 'presentation-dialog-title' },
      ['Apresentação'],
    );
    this.fullscreenBtn = el(
      'button',
      {
        type: 'button',
        class: 'ui-icon-btn',
        'aria-label': 'Entrar em tela cheia (F)',
        'aria-pressed': 'false',
        title: 'Tela cheia (F)',
      },
      [createFullscreenEnterIcon()],
    );

    const closeBtn = el(
      'button',
      {
        type: 'button',
        class: 'ui-icon-btn',
        'aria-label': 'Sair do modo apresentação',
      },
      [createCloseIcon()],
    );

    this.bodyEl = el('div', { class: 'dialog-body' });
    this.footerEl = el('div', { class: 'dialog-footer' });

    this.element = el(
      'dialog',
      {
        class: 'mb-dialog mb-dialog--presentation',
        'aria-labelledby': 'presentation-dialog-title',
      },
      [
        el('div', { class: 'dialog-header' }, [
          this.titleEl,
          el('div', { class: 'dialog-header-actions' }, [this.fullscreenBtn, closeBtn]),
        ]),
        this.bodyEl,
        this.footerEl,
      ],
    );

    this.fullscreenBtn.addEventListener('click', () => {
      void this.toggleFullscreen();
    });

    document.addEventListener('fullscreenchange', () => {
      this.syncFullscreenUI();
    });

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
      if (!this.element.open || this.queue.length === 0) return;
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        this.stopAutoAdvance();
        this.goTo(this.index + 1);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        this.stopAutoAdvance();
        this.goTo(this.index - 1);
      } else if (
        event.key === ' ' &&
        !(event.target instanceof HTMLButtonElement) &&
        !(event.target instanceof HTMLSelectElement)
      ) {
        event.preventDefault();
        this.toggleAutoAdvance();
      } else if (
        (event.key === 'f' || event.key === 'F') &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        event.preventDefault();
        void this.toggleFullscreen();
      }
    });

    subscribeReducedMotion(() => {
      // Reduced motion não impede avanço manual nem leitura; apenas respeita transições via CSS
    });
  }

  open(stacks: readonly StackDTO[], trigger: HTMLElement | null): void {
    this.returnFocusTo = trigger;
    this.pinColorByStack = new Map(stacks.map((s) => [s.id, s.pinColor]));
    // Snapshot imutável da sessão: ocultas intercaladas primeiro, depois frente, sem repetições
    this.queue = buildPresentationQueue(stacks);
    this.index = 0;
    this.slideDir = null;
    this.isPlaying = false; // Manual por padrão
    this.clearTimer();
    this.render();

    if (!this.element.open) {
      this.element.showModal();
    }
  }

  close(): void {
    this.stopAutoAdvance();
    this.isImmersiveFallback = false;
    delete this.element.dataset.fullscreen;
    if (document.fullscreenElement === this.element && typeof document.exitFullscreen === 'function') {
      void document.exitFullscreen().catch(() => {
        // Ignora caso já tenha saído da tela cheia
      });
    }
    this.syncFullscreenUI();
    if (this.element.open) {
      this.element.close();
    }
    this.queue = [];
    this.returnFocusTo?.focus();
  }

  private isFullscreenActive(): boolean {
    return document.fullscreenElement === this.element || this.isImmersiveFallback;
  }

  private async toggleFullscreen(): Promise<void> {
    if (document.fullscreenElement === this.element) {
      if (typeof document.exitFullscreen === 'function') {
        try {
          await document.exitFullscreen();
        } catch {
          // Fallback silencioso
        }
      }
      this.isImmersiveFallback = false;
      this.syncFullscreenUI();
      return;
    }

    if (typeof this.element.requestFullscreen === 'function') {
      try {
        await this.element.requestFullscreen();
        this.isImmersiveFallback = false;
        this.syncFullscreenUI();
        return;
      } catch {
        // Alguns navegadores/ambientes bloqueiam Fullscreen API — usa tela cheia imersiva CSS
      }
    }

    this.isImmersiveFallback = !this.isImmersiveFallback;
    this.syncFullscreenUI();
  }

  private syncFullscreenUI(): void {
    const active = this.isFullscreenActive();
    if (active) {
      this.element.dataset.fullscreen = 'true';
    } else {
      delete this.element.dataset.fullscreen;
    }
    const label = active ? 'Sair da tela cheia (F)' : 'Entrar em tela cheia (F)';
    this.fullscreenBtn.setAttribute('aria-label', label);
    this.fullscreenBtn.setAttribute('title', label);
    this.fullscreenBtn.setAttribute('aria-pressed', String(active));
    clearChildren(this.fullscreenBtn);
    this.fullscreenBtn.appendChild(
      active ? createFullscreenExitIcon() : createFullscreenEnterIcon(),
    );
  }

  private goTo(nextIndex: number): void {
    if (nextIndex < 0 || nextIndex >= this.queue.length) return;
    this.slideDir = nextIndex > this.index ? 'next' : 'prev';
    this.index = nextIndex;
    playPaperFlipSound();
    if (this.index >= this.queue.length - 1) {
      // Para automaticamente ao chegar no último recado (sem loop)
      this.stopAutoAdvance();
    }
    this.render();
  }

  private toggleAutoAdvance(): void {
    if (this.queue.length <= 1) return;
    if (this.isPlaying) {
      this.stopAutoAdvance();
      this.render();
      return;
    }
    if (this.index >= this.queue.length - 1) {
      return;
    }
    this.isPlaying = true;
    this.scheduleNextTick();
    this.render();
  }

  private stopAutoAdvance(): void {
    this.isPlaying = false;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timerId !== null) {
      window.clearTimeout(this.timerId);
      this.timerId = null;
    }
  }

  private scheduleNextTick(): void {
    this.clearTimer();
    if (!this.isPlaying || this.index >= this.queue.length - 1) {
      this.isPlaying = false;
      return;
    }
    this.timerId = window.setTimeout(() => {
      if (!this.isPlaying) return;
      if (this.index < this.queue.length - 1) {
        this.slideDir = 'next';
        this.index += 1;
        if (this.index >= this.queue.length - 1) {
          this.stopAutoAdvance();
        } else {
          this.scheduleNextTick();
        }
        this.render();
      } else {
        this.stopAutoAdvance();
        this.render();
      }
    }, this.intervalMs);
  }

  private render(): void {
    clearChildren(this.bodyEl);
    clearChildren(this.footerEl);

    if (this.queue.length === 0) {
      this.titleEl.textContent = 'Apresentação';
      this.bodyEl.appendChild(
        el('p', { style: 'margin: 0; font-size: 15px; line-height: 1.5;' }, [
          'Ainda não há recados no mural para apresentar.',
        ]),
      );
      const exitBtn = el('button', { type: 'button', class: 'ui-btn ui-btn--primary' }, [
        'Fechar',
      ]);
      exitBtn.addEventListener('click', () => this.close());
      this.footerEl.appendChild(exitBtn);
      return;
    }

    const slide = this.queue[this.index];
    if (!slide) return;
    const total = this.queue.length;
    const isLast = this.index === total - 1;

    this.titleEl.textContent = `Apresentação · ${this.index + 1} de ${total}`;

    const metaLabel = slide.isHiddenLayer
      ? `Recado oculto (${slide.positionInStack}º na pilha de ${slide.stackTotal})`
      : slide.stackTotal > 1
        ? `Frente da pilha (1º de ${slide.stackTotal})`
        : 'Recado único';

    const pinColor = this.pinColorByStack.get(slide.stackId) ?? 'crimson';
    const fullTextEl = el('p', { class: 'full-note-text' });
    renderFormattedNoteText(fullTextEl, slide.note.message, slide.note.style);

    const sheetChildren: Node[] = [
      el('span', {
        class: 'stack-pin',
        'data-pin-color': pinColor,
        'aria-hidden': 'true',
      }),
      fullTextEl,
    ];

    if (slide.note.imageUrl) {
      const img = el('img', {
        src: slide.note.imageUrl,
        alt: 'Imagem anexada ao recado',
        class: 'full-note-image',
      });
      sheetChildren.push(el('div', { class: 'full-note-image-wrap' }, [img]));
    }

    const progressPct = Math.round(((this.index + 1) / total) * 100);
    const progressFill = el('div', { class: 'presentation-progress-fill' });
    progressFill.style.width = `${progressPct}%`;

    const sheetAttrs: Record<string, string | boolean | undefined> = {
      class: 'full-note-sheet presentation-note-sheet',
      'data-note-paper': getNotePaperColor(slide.note.style),
      'data-has-stack': slide.stackTotal > 1 ? 'true' : undefined,
      'data-has-image': slide.note.imageUrl ? 'true' : undefined,
    };
    if (this.slideDir) {
      sheetAttrs['data-slide-dir'] = this.slideDir;
    }

    const PRES_TILT_ANGLES = [-0.9, 0.75, -0.55, 0.85, -0.7] as const;
    const sheetTilt = PRES_TILT_ANGLES[this.index % PRES_TILT_ANGLES.length] ?? -0.7;
    const sheetEl = el('div', sheetAttrs, sheetChildren);
    sheetEl.style.setProperty('--sheet-rot', `${sheetTilt}deg`);

    const stage = el('div', { class: 'presentation-stage' }, [
      el('div', { class: 'presentation-progress-track', 'aria-hidden': 'true' }, [
        progressFill,
      ]),
      el('div', { class: 'presentation-slide-meta' }, [
        el('span', {}, [metaLabel]),
        el('span', { class: 'stack-nav-meta' }, [
          this.isPlaying
            ? `Avanço automático (${this.intervalMs / 1000}s)`
            : 'Modo manual',
        ]),
      ]),
      el('div', { class: 'presentation-canvas' }, [sheetEl]),
    ]);

    if (isLast) {
      stage.appendChild(
        el('p', { class: 'presentation-end-note', role: 'status' }, [
          'Último recado desta sessão. A apresentação para ao final sem repetir recados.',
        ]),
      );
    }

    this.bodyEl.appendChild(stage);

    const prevBtn = el(
      'button',
      {
        type: 'button',
        class: 'ui-btn',
        disabled: this.index === 0,
      },
      [createPrevIcon(), 'Anterior'],
    );
    prevBtn.addEventListener('click', () => {
      this.stopAutoAdvance();
      this.goTo(this.index - 1);
    });

    const nextBtn = el(
      'button',
      {
        type: 'button',
        class: 'ui-btn ui-btn--primary',
        disabled: isLast,
      },
      ['Próximo', createNextIcon()],
    );
    nextBtn.addEventListener('click', () => {
      this.stopAutoAdvance();
      this.goTo(this.index + 1);
    });

    const playPauseBtn = el(
      'button',
      {
        type: 'button',
        class: 'ui-btn',
        disabled: total <= 1 || (isLast && !this.isPlaying),
        'aria-pressed': String(this.isPlaying),
      },
      [
        this.isPlaying ? createPauseIcon() : createPlayIcon(),
        this.isPlaying ? 'Pausar' : 'Autoavançar',
      ],
    );
    playPauseBtn.addEventListener('click', () => this.toggleAutoAdvance());

    const intervalSelect = el(
      'select',
      {
        class: 'ui-select',
        'aria-label': 'Intervalo do avanço automático',
      },
      INTERVAL_OPTIONS_MS.map((ms) => {
        const opt = el('option', { value: String(ms) }, [`${ms / 1000}s`]);
        if (ms === this.intervalMs) {
          opt.selected = true;
        }
        return opt;
      }),
    );
    intervalSelect.addEventListener('change', () => {
      const chosen = Number(intervalSelect.value);
      if (Number.isFinite(chosen) && chosen >= 2000) {
        this.intervalMs = chosen;
        if (this.isPlaying) {
          this.scheduleNextTick();
        }
        this.render();
      }
    });

    const exitBtn = el('button', { type: 'button', class: 'ui-btn' }, ['Sair (Esc)']);
    exitBtn.addEventListener('click', () => this.close());

    this.footerEl.appendChild(
      el('div', { class: 'presentation-controls' }, [
        el('div', { class: 'presentation-nav-group' }, [prevBtn, nextBtn]),
        el('div', { class: 'presentation-auto-group' }, [
          playPauseBtn,
          intervalSelect,
          exitBtn,
        ]),
      ]),
    );
  }
}
