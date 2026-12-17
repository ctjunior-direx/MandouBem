import {
  applyRunStyleAttrs,
  clearChildren,
  el,
  renderFormattedNoteText,
} from '../lib/dom';
import { playSoftClickSound } from '../lib/sound';
import { inspectRasterImage, MAX_IMAGE_BYTES } from '../shared/image-validation';
import {
  applyStyleToRunRange,
  compactTextRuns,
  countUserChars,
  DEFAULT_NOTE_PAPER,
  DEFAULT_NOTE_STYLE,
  getNotePaperColor,
  getNoteTextRuns,
  MAX_MESSAGE_CHARS,
  normalizeLineEndings,
  normalizeNoteStyle,
  validateMessage,
} from '../shared/text-rules';
import type {
  DraftNote,
  NoteDTO,
  NoteFontSize,
  NoteImageUpdate,
  NoteInkColor,
  NotePaperColor,
  NoteStyle,
  NoteTextAlign,
  TextRun,
  TextRunStyle,
} from '../shared/types';
import {
  createAlignCenterIcon,
  createAlignLeftIcon,
  createCloseIcon,
  createImageIcon,
} from './icons';

export interface EditorEditSavePayload {
  noteId: string;
  message: string;
  style: NoteStyle;
  imageAction: NoteImageUpdate;
}

export interface EditorDialogOptions {
  onStartPlacement: (draft: DraftNote) => void;
  onSaveEdit: (payload: EditorEditSavePayload) => Promise<void>;
  onCancelDraft: () => void;
}

const INK_COLOR_OPTIONS: ReadonlyArray<{
  id: NoteInkColor;
  label: string;
  swatch: string;
}> = [
  { id: 'ink', label: 'Grafite', swatch: '#22201c' },
  { id: 'teal', label: 'Verde CT', swatch: '#00474a' },
  { id: 'orange', label: 'Laranja CT', swatch: '#b84200' },
  { id: 'crimson', label: 'Vermelho', swatch: '#a61c24' },
  { id: 'cobalt', label: 'Azul', swatch: '#1a469e' },
  { id: 'violet', label: 'Roxo', swatch: '#5b21b6' },
  { id: 'emerald', label: 'Verde', swatch: '#0f6b48' },
];

const SIZE_OPTIONS: ReadonlyArray<{
  id: NoteFontSize;
  shortLabel: string;
  ariaLabel: string;
}> = [
  { id: 'sm', shortLabel: 'P', ariaLabel: 'Fonte pequena' },
  { id: 'md', shortLabel: 'M', ariaLabel: 'Fonte média' },
  { id: 'lg', shortLabel: 'G', ariaLabel: 'Fonte grande' },
];

const PAPER_COLOR_OPTIONS: ReadonlyArray<{
  id: NotePaperColor;
  label: string;
}> = [
  { id: 'yellow', label: 'Amarelo (padrão)' },
  { id: 'pink', label: 'Rosa' },
  { id: 'blue', label: 'Azul' },
  { id: 'green', label: 'Verde' },
  { id: 'orange', label: 'Laranja' },
];

const ZWSP = '\u200B';
const ZWSP_REGEX = /\u200B/g;

export class EditorDialog {
  readonly element: HTMLDialogElement;
  private readonly dialogTitleEl: HTMLHeadingElement;
  private readonly richInput: HTMLDivElement;
  private readonly counterEl: HTMLSpanElement;
  private readonly fileInput: HTMLInputElement;
  private readonly attachBtn: HTMLButtonElement;
  private readonly mediaNoticeEl: HTMLParagraphElement;
  private readonly previewContainer: HTMLDivElement;
  private readonly errorEl: HTMLParagraphElement;
  private readonly submitBtn: HTMLButtonElement;

  private readonly notePadEl: HTMLDivElement;
  private readonly livePreviewNoteEl: HTMLDivElement;
  private readonly livePreviewTextEl: HTMLParagraphElement;
  private readonly livePreviewPhotoWrap: HTMLDivElement;
  private readonly livePreviewPhotoImg: HTMLImageElement;

  private readonly boldBtn: HTMLButtonElement;
  private readonly italicBtn: HTMLButtonElement;
  private readonly underlineBtn: HTMLButtonElement;
  private readonly alignToggleBtn: HTMLButtonElement;
  private readonly colorTriggerBtn: HTMLButtonElement;
  private readonly colorPopoverEl: HTMLDivElement;
  private readonly sizeButtons = new Map<NoteFontSize, HTMLButtonElement>();
  private readonly colorButtons = new Map<NoteInkColor, HTMLButtonElement>();
  private readonly paperButtons = new Map<NotePaperColor, HTMLButtonElement>();

  private mode: 'create' | 'edit' = 'create';
  private editingNoteId: string | null = null;
  private editingOriginalImageUrl: string | null = null;
  private editingRemoveImage = false;
  private isSavingEdit = false;

  private runs: TextRun[] = [];
  private align: NoteTextAlign = 'left';
  private paper: NotePaperColor = DEFAULT_NOTE_PAPER;
  private activeFormat: Required<TextRunStyle> = {
    bold: false,
    italic: false,
    underline: false,
    color: 'ink',
    size: 'md',
  };
  private isComposing = false;

  private draft: DraftNote = {
    message: '',
    style: { ...DEFAULT_NOTE_STYLE },
    imageFile: null,
    imagePreviewUrl: null,
  };
  private mediaEnabled = true;
  private returnFocusTo: HTMLElement | null = null;
  private readonly options: EditorDialogOptions;
  private readonly boundSelectionChange: () => void;

  constructor(options: EditorDialogOptions) {
    this.options = options;

    this.dialogTitleEl = el(
      'h2',
      { class: 'dialog-title', id: 'editor-dialog-title' },
      ['Novo recado'],
    );

    this.richInput = el('div', {
      id: 'note-message-input',
      class: 'editor-rich-input',
      contenteditable: 'true',
      role: 'textbox',
      'aria-multiline': 'true',
      'aria-label': 'Mensagem do recado (máximo de 150 caracteres)',
      'aria-describedby': 'note-char-counter note-editor-error',
      'data-placeholder': 'Escreva seu recado...',
      spellcheck: 'true',
    });

    this.counterEl = el('span', {
      id: 'note-char-counter',
      class: 'sr-only',
      'aria-live': 'polite',
    });

    // --- Barra de formatação controlada (por trecho selecionado ou digitação) ---
    const preventFocusLoss = (e: MouseEvent) => {
      e.preventDefault();
    };

    this.boldBtn = el(
      'button',
      {
        type: 'button',
        class: 'fmt-btn fmt-btn--bold',
        'aria-label': 'Negrito (Ctrl+B)',
        'aria-pressed': 'false',
        title: 'Negrito (Ctrl+B)',
      },
      ['N'],
    );
    this.italicBtn = el(
      'button',
      {
        type: 'button',
        class: 'fmt-btn fmt-btn--italic',
        'aria-label': 'Itálico (Ctrl+I)',
        'aria-pressed': 'false',
        title: 'Itálico (Ctrl+I)',
      },
      ['I'],
    );
    this.underlineBtn = el(
      'button',
      {
        type: 'button',
        class: 'fmt-btn fmt-btn--underline',
        'aria-label': 'Sublinhado (Ctrl+U)',
        'aria-pressed': 'false',
        title: 'Sublinhado (Ctrl+U)',
      },
      ['S'],
    );

    for (const btn of [this.boldBtn, this.italicBtn, this.underlineBtn]) {
      btn.addEventListener('mousedown', preventFocusLoss);
    }

    this.boldBtn.addEventListener('click', () => {
      this.applyFormatPatch({ bold: !this.activeFormat.bold });
    });
    this.italicBtn.addEventListener('click', () => {
      this.applyFormatPatch({ italic: !this.activeFormat.italic });
    });
    this.underlineBtn.addEventListener('click', () => {
      this.applyFormatPatch({ underline: !this.activeFormat.underline });
    });

    const sizeGroupChildren: Node[] = [];
    for (const opt of SIZE_OPTIONS) {
      const btn = el(
        'button',
        {
          type: 'button',
          class: `fmt-btn fmt-btn--size fmt-btn--size-${opt.id}`,
          'aria-label': opt.ariaLabel,
          'aria-pressed': opt.id === 'md' ? 'true' : 'false',
          title: opt.ariaLabel,
        },
        [opt.shortLabel],
      );
      btn.addEventListener('mousedown', preventFocusLoss);
      btn.addEventListener('click', () => {
        this.applyFormatPatch({ size: opt.id });
      });
      this.sizeButtons.set(opt.id, btn);
      sizeGroupChildren.push(btn);
    }

    this.alignToggleBtn = el(
      'button',
      {
        type: 'button',
        class: 'fmt-btn',
        'aria-label': 'Centralizar texto',
        'aria-pressed': 'false',
        title: 'Alternar alinhamento (esquerda / centro)',
      },
      [createAlignLeftIcon(15)],
    );
    this.alignToggleBtn.addEventListener('mousedown', preventFocusLoss);
    this.alignToggleBtn.addEventListener('click', () => {
      this.setAlignment(this.align === 'center' ? 'left' : 'center');
    });

    const swatchChildren: Node[] = [];
    for (const opt of INK_COLOR_OPTIONS) {
      const swatchBtn = el('button', {
        type: 'button',
        class: 'fmt-color-btn',
        'data-color': opt.id,
        'aria-label': `Cor da tinta: ${opt.label}`,
        'aria-pressed': opt.id === 'ink' ? 'true' : 'false',
        title: opt.label,
      });
      swatchBtn.style.setProperty('--swatch-color', opt.swatch);
      swatchBtn.addEventListener('mousedown', preventFocusLoss);
      swatchBtn.addEventListener('click', () => {
        this.applyFormatPatch({ color: opt.id });
        this.closeColorPopover();
      });
      this.colorButtons.set(opt.id, swatchBtn);
      swatchChildren.push(swatchBtn);
    }

    this.colorTriggerBtn = el(
      'button',
      {
        type: 'button',
        class: 'fmt-btn fmt-color-trigger',
        'aria-label': 'Cor do texto',
        'aria-haspopup': 'true',
        'aria-expanded': 'false',
        title: 'Cor do texto',
      },
      [
        el('span', { class: 'fmt-color-letter', 'aria-hidden': 'true' }, ['A']),
        el('span', { class: 'fmt-color-bar', 'aria-hidden': 'true' }),
      ],
    );
    this.colorTriggerBtn.style.setProperty('--active-ink-color', '#22201c');
    this.colorTriggerBtn.addEventListener('mousedown', preventFocusLoss);
    this.colorTriggerBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      const willOpen = this.colorPopoverEl.hidden;
      this.colorPopoverEl.hidden = !willOpen;
      this.colorTriggerBtn.setAttribute('aria-expanded', String(willOpen));
    });

    this.colorPopoverEl = el(
      'div',
      {
        class: 'fmt-color-popover',
        role: 'group',
        'aria-label': 'Escolher cor do texto',
        hidden: true,
      },
      swatchChildren,
    );
    this.colorPopoverEl.addEventListener('mousedown', preventFocusLoss);

    const colorDropdownWrap = el('div', { class: 'fmt-color-dropdown' }, [
      this.colorTriggerBtn,
      this.colorPopoverEl,
    ]);

    const formattingToolbar = el(
      'div',
      {
        class: 'editor-format-bar',
        role: 'toolbar',
        'aria-label': 'Formatação do recado',
      },
      [
        el('div', { class: 'fmt-group', role: 'group', 'aria-label': 'Estilo do texto' }, [
          this.boldBtn,
          this.italicBtn,
          this.underlineBtn,
        ]),
        el('span', { class: 'fmt-divider', 'aria-hidden': 'true' }),
        el(
          'div',
          { class: 'fmt-group', role: 'group', 'aria-label': 'Tamanho da fonte' },
          sizeGroupChildren,
        ),
        el('span', { class: 'fmt-divider', 'aria-hidden': 'true' }),
        this.alignToggleBtn,
        el('span', { class: 'fmt-divider', 'aria-hidden': 'true' }),
        colorDropdownWrap,
      ],
    );

    // --- Prévia ao vivo 1:1 do post-it exatamente como aparece no mural ---
    this.livePreviewTextEl = el('p', { class: 'note-preview-text' });
    this.livePreviewPhotoImg = el('img', {
      alt: '',
      class: 'note-card-photo',
    });
    this.livePreviewPhotoWrap = el(
      'div',
      { class: 'note-card-photo-wrap', hidden: true, 'aria-hidden': 'true' },
      [this.livePreviewPhotoImg],
    );

    this.livePreviewNoteEl = el(
      'div',
      { class: 'editor-preview-note', 'data-note-paper': DEFAULT_NOTE_PAPER },
      [
        el('div', { class: 'editor-preview-paper' }, [
          this.livePreviewTextEl,
          this.livePreviewPhotoWrap,
        ]),
        el('span', {
          class: 'stack-pin',
          'data-pin-color': 'tangerine',
          'aria-hidden': 'true',
        }),
      ],
    );

    const paperSwatchNodes: Node[] = [];
    for (const opt of PAPER_COLOR_OPTIONS) {
      const btn = el('button', {
        type: 'button',
        class: 'paper-swatch-btn',
        'data-note-paper': opt.id,
        'aria-label': `Cor do post-it: ${opt.label}`,
        'aria-pressed': opt.id === DEFAULT_NOTE_PAPER ? 'true' : 'false',
        title: `Post-it ${opt.label}`,
      });
      btn.addEventListener('mousedown', preventFocusLoss);
      btn.addEventListener('click', () => {
        this.setPaperColor(opt.id);
      });
      this.paperButtons.set(opt.id, btn);
      paperSwatchNodes.push(btn);
    }

    const livePreviewSection = el('aside', {
      class: 'editor-live-preview',
      'aria-label': 'Prévia fiel no mural',
    }, [
      el('span', { class: 'editor-preview-label' }, ['Prévia no mural']),
      el('div', { class: 'editor-preview-cork' }, [this.livePreviewNoteEl]),
      el(
        'div',
        {
          class: 'editor-paper-picker',
          role: 'group',
          'aria-label': 'Cor do post-it',
        },
        paperSwatchNodes,
      ),
    ]);

    this.fileInput = el('input', {
      type: 'file',
      accept: 'image/jpeg,image/png,image/webp,image/gif',
      class: 'sr-only',
      id: 'note-image-input',
    });

    this.attachBtn = el(
      'button',
      {
        type: 'button',
        class: 'ui-btn',
      },
      [createImageIcon(18), 'Anexar imagem (opcional)'],
    );

    this.mediaNoticeEl = el('p', {
      class: 'stack-nav-meta',
      hidden: true,
    });

    this.previewContainer = el('div', { hidden: true });

    this.errorEl = el('p', {
      id: 'note-editor-error',
      class: 'form-error',
      role: 'alert',
      hidden: true,
    });

    const closeBtn = el(
      'button',
      {
        type: 'button',
        class: 'ui-icon-btn',
        'aria-label': 'Fechar editor',
      },
      [createCloseIcon()],
    );

    const cancelBtn = el(
      'button',
      {
        type: 'button',
        class: 'ui-btn',
      },
      ['Cancelar'],
    );

    this.submitBtn = el(
      'button',
      {
        type: 'submit',
        class: 'ui-btn ui-btn--primary',
      },
      ['Colocar'],
    );

    this.notePadEl = el(
      'div',
      { class: 'editor-note-pad', 'data-note-paper': DEFAULT_NOTE_PAPER },
      [this.richInput, this.counterEl],
    );

    const editorLeftCol = el('div', { class: 'editor-main-col' }, [this.notePadEl]);

    const form = el('form', { novalidate: true }, [
      el('div', { class: 'dialog-header' }, [this.dialogTitleEl, closeBtn]),
      el('div', { class: 'dialog-body' }, [
        formattingToolbar,
        el('div', { class: 'editor-workspace' }, [editorLeftCol, livePreviewSection]),
        el('div', { class: 'image-upload-row' }, [
          this.fileInput,
          this.attachBtn,
          el('span', { class: 'stack-nav-meta' }, ['JPG, PNG, WebP ou GIF · máx. 5 MB']),
        ]),
        this.mediaNoticeEl,
        this.previewContainer,
        this.errorEl,
      ]),
      el('div', { class: 'dialog-footer' }, [cancelBtn, this.submitBtn]),
    ]);

    this.element = el(
      'dialog',
      {
        class: 'mb-dialog mb-dialog--editor',
        'aria-labelledby': 'editor-dialog-title',
      },
      [form],
    );

    // --- Eventos de edição rica segura ---
    this.richInput.addEventListener('compositionstart', () => {
      this.isComposing = true;
    });

    this.richInput.addEventListener('compositionend', () => {
      this.isComposing = false;
      this.syncRunsFromDom();
    });

    this.richInput.addEventListener('input', () => {
      if (this.isComposing) return;
      this.syncRunsFromDom();
    });

    this.richInput.addEventListener('paste', (event) => {
      event.preventDefault();
      const plain = normalizeLineEndings(
        event.clipboardData?.getData('text/plain') ?? '',
      ).replace(ZWSP_REGEX, '');
      if (!plain) return;
      this.insertPlainTextAtSelection(plain);
    });

    this.richInput.addEventListener('keydown', (event) => {
      if (this.isComposing) return;

      if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        this.insertPlainTextAtSelection('\n');
        return;
      }

      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 'b') {
        event.preventDefault();
        this.applyFormatPatch({ bold: !this.activeFormat.bold });
      } else if (key === 'i') {
        event.preventDefault();
        this.applyFormatPatch({ italic: !this.activeFormat.italic });
      } else if (key === 'u') {
        event.preventDefault();
        this.applyFormatPatch({ underline: !this.activeFormat.underline });
      }
    });

    this.boundSelectionChange = () => {
      if (!this.element.open) return;
      if (document.activeElement !== this.richInput) return;
      this.syncToolbarFromSelection();
    };
    document.addEventListener('selectionchange', this.boundSelectionChange);

    this.attachBtn.addEventListener('click', () => {
      if (!this.mediaEnabled) return;
      this.fileInput.click();
    });

    this.fileInput.addEventListener('change', () => {
      void this.handleFileSelection();
    });

    closeBtn.addEventListener('click', () => this.cancelAndClose());
    cancelBtn.addEventListener('click', () => this.cancelAndClose());

    this.element.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.cancelAndClose();
    });

    this.element.addEventListener('click', (event) => {
      if (event.target === this.element) {
        this.cancelAndClose();
        return;
      }
      if (!this.colorPopoverEl.hidden && !colorDropdownWrap.contains(event.target as Node)) {
        this.closeColorPopover();
      }
    });

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.handleSubmit();
    });

    this.syncToolbarUI();
    this.syncCounterAndLivePreview();
  }

  setMediaEnabled(enabled: boolean): void {
    this.mediaEnabled = enabled;
    this.attachBtn.disabled = !enabled;
    if (!enabled) {
      this.mediaNoticeEl.hidden = false;
      this.mediaNoticeEl.textContent =
        'Upload de imagem indisponível: armazenamento Filebase S3 não configurado neste servidor.';
      this.clearImage();
    } else {
      this.mediaNoticeEl.hidden = true;
      this.mediaNoticeEl.textContent = '';
    }
  }

  open(trigger: HTMLElement | null, existingDraft?: DraftNote): void {
    this.mode = 'create';
    this.editingNoteId = null;
    this.editingOriginalImageUrl = null;
    this.editingRemoveImage = false;
    this.isSavingEdit = false;
    this.dialogTitleEl.textContent = 'Novo recado';
    this.submitBtn.textContent = 'Colocar';
    this.returnFocusTo = trigger;

    if (existingDraft) {
      this.draft = {
        message: existingDraft.message,
        style: normalizeNoteStyle(existingDraft.style, existingDraft.message),
        imageFile: existingDraft.imageFile,
        imagePreviewUrl: existingDraft.imagePreviewUrl,
      };
    }

    this.loadContentIntoEditor(this.draft.message, this.draft.style);
    this.renderAttachmentPreview();
    this.clearError();

    if (!this.element.open) {
      this.element.showModal();
    }
    this.focusEditorAtEnd();
  }

  openForEdit(note: NoteDTO, trigger: HTMLElement | null): void {
    this.mode = 'edit';
    this.editingNoteId = note.id;
    this.editingOriginalImageUrl = note.imageUrl;
    this.editingRemoveImage = false;
    this.isSavingEdit = false;
    this.dialogTitleEl.textContent = 'Editar recado';
    this.submitBtn.textContent = 'Salvar alterações';
    this.returnFocusTo = trigger;

    if (this.draft.imagePreviewUrl) {
      URL.revokeObjectURL(this.draft.imagePreviewUrl);
    }
    this.draft = {
      message: note.message,
      style: normalizeNoteStyle(note.style, note.message),
      imageFile: null,
      imagePreviewUrl: null,
    };

    this.loadContentIntoEditor(note.message, note.style);
    this.renderAttachmentPreview();
    this.clearError();

    if (!this.element.open) {
      this.element.showModal();
    }
    this.focusEditorAtEnd();
  }

  resetDraft(): void {
    if (this.draft.imagePreviewUrl) {
      URL.revokeObjectURL(this.draft.imagePreviewUrl);
    }
    this.mode = 'create';
    this.editingNoteId = null;
    this.editingOriginalImageUrl = null;
    this.editingRemoveImage = false;
    this.draft = {
      message: '',
      style: { ...DEFAULT_NOTE_STYLE },
      imageFile: null,
      imagePreviewUrl: null,
    };
    this.runs = [];
    this.align = 'left';
    this.paper = DEFAULT_NOTE_PAPER;
    this.activeFormat = {
      bold: false,
      italic: false,
      underline: false,
      color: 'ink',
      size: 'md',
    };
    this.fileInput.value = '';
    this.renderEditorDomFromRuns();
    this.syncToolbarUI();
    this.renderAttachmentPreview();
    this.syncCounterAndLivePreview();
    this.clearError();
  }

  private loadContentIntoEditor(message: string, style?: NoteStyle): void {
    const normalized = normalizeNoteStyle(style, message);
    this.align = normalized.align;
    this.paper = getNotePaperColor(normalized);
    this.runs = message.length > 0 ? getNoteTextRuns(message, normalized) : [];

    const lastRun = this.runs[this.runs.length - 1];
    this.activeFormat = {
      bold: lastRun ? Boolean(lastRun.bold) : normalized.bold,
      italic: lastRun ? Boolean(lastRun.italic) : normalized.italic,
      underline: lastRun ? Boolean(lastRun.underline) : normalized.underline,
      color: lastRun?.color ?? normalized.color,
      size: lastRun?.size ?? normalized.size,
    };

    this.renderEditorDomFromRuns();
    this.syncToolbarUI();
    this.syncCounterAndLivePreview();
  }

  private focusEditorAtEnd(): void {
    this.richInput.focus();
    const totalLen = this.getPlainMessage().length;
    if (totalLen > 0) {
      this.restoreCharacterSelection(totalLen, totalLen);
    }
  }

  private getPlainMessage(): string {
    return this.runs.map((r) => r.text).join('');
  }

  private getEffectiveImageUrl(): string | null {
    if (this.draft.imagePreviewUrl) {
      return this.draft.imagePreviewUrl;
    }
    if (this.mode === 'edit' && !this.editingRemoveImage) {
      return this.editingOriginalImageUrl;
    }
    return null;
  }

  private buildCurrentStyle(normalizedMessage?: string): NoteStyle {
    const compacted = compactTextRuns(this.runs);
    const first = compacted[0];
    const uniform = compacted.length === 1 && first !== undefined;
    const raw: NoteStyle = {
      bold: uniform ? Boolean(first.bold) : this.activeFormat.bold,
      italic: uniform ? Boolean(first.italic) : this.activeFormat.italic,
      underline: uniform ? Boolean(first.underline) : this.activeFormat.underline,
      color: uniform ? (first.color ?? 'ink') : this.activeFormat.color,
      size: uniform ? (first.size ?? 'md') : this.activeFormat.size,
      align: this.align,
      paper: this.paper,
      ...(compacted.length > 0 ? { runs: compacted } : {}),
    };
    return normalizeNoteStyle(raw, normalizedMessage);
  }

  private setPaperColor(nextPaper: NotePaperColor): void {
    if (this.paper !== nextPaper) {
      playSoftClickSound();
    }
    this.paper = nextPaper;
    this.syncToolbarUI();
    this.syncCounterAndLivePreview();
  }

  private setAlignment(nextAlign: NoteTextAlign): void {
    this.align = nextAlign;
    this.richInput.setAttribute('data-note-align', this.align);
    this.syncToolbarUI();
    this.syncCounterAndLivePreview();
    this.richInput.focus();
  }

  private applyFormatPatch(patch: Partial<TextRunStyle>): void {
    const nextActive: Required<TextRunStyle> = {
      bold: patch.bold !== undefined ? patch.bold : this.activeFormat.bold,
      italic: patch.italic !== undefined ? patch.italic : this.activeFormat.italic,
      underline:
        patch.underline !== undefined ? patch.underline : this.activeFormat.underline,
      color: patch.color !== undefined ? patch.color : this.activeFormat.color,
      size: patch.size !== undefined ? patch.size : this.activeFormat.size,
    };
    this.activeFormat = nextActive;

    const selRange = this.getCharacterSelectionRange();
    if (selRange && selRange.start !== selRange.end) {
      // Aplica somente nas palavras/letras selecionadas!
      this.runs = applyStyleToRunRange(this.runs, selRange.start, selRange.end, patch);
      this.draft.message = this.getPlainMessage();
      this.renderEditorDomFromRuns();
      this.restoreCharacterSelection(selRange.start, selRange.end);
      this.syncToolbarUI();
      this.syncCounterAndLivePreview();
      return;
    }

    // Sem seleção ativa: prepara um span estilizado no cursor para o próximo texto digitado
    const caretOffset = selRange ? selRange.start : this.getPlainMessage().length;
    this.renderEditorDomFromRuns({ caretOffset, format: nextActive });
    this.syncToolbarUI();
    this.syncCounterAndLivePreview();
  }

  private insertPlainTextAtSelection(plainText: string): void {
    const sel = this.getCharacterSelectionRange();
    const totalLen = this.getPlainMessage().length;
    const start = sel ? sel.start : totalLen;
    const end = sel ? sel.end : totalLen;

    const beforeRuns = this.sliceRuns(this.runs, 0, start);
    const afterRuns = this.sliceRuns(this.runs, end, totalLen);
    const insertedRun: TextRun = {
      text: plainText,
      ...this.activeFormat,
    };

    this.runs = compactTextRuns([...beforeRuns, insertedRun, ...afterRuns]);
    this.draft.message = this.getPlainMessage();
    this.renderEditorDomFromRuns();
    const nextCaret = start + plainText.length;
    this.restoreCharacterSelection(nextCaret, nextCaret);
    this.syncToolbarUI();
    this.syncCounterAndLivePreview();
    this.clearError();
  }

  private sliceRuns(runs: readonly TextRun[], start: number, end: number): TextRun[] {
    if (end <= start) return [];
    const out: TextRun[] = [];
    let cursor = 0;
    for (const run of runs) {
      const rStart = cursor;
      const rEnd = cursor + run.text.length;
      cursor = rEnd;
      if (rEnd <= start || rStart >= end) continue;
      const from = Math.max(0, start - rStart);
      const to = Math.min(run.text.length, end - rStart);
      if (to > from) {
        out.push({ ...run, text: run.text.slice(from, to) });
      }
    }
    return out;
  }

  private renderEditorDomFromRuns(
    typingAnchor?: { caretOffset: number; format: Required<TextRunStyle> },
  ): void {
    clearChildren(this.richInput);
    this.richInput.setAttribute('data-note-align', this.align);

    let anchorTextNode: Text | null = null;
    const totalLen = this.getPlainMessage().length;

    const createStyledSpan = (text: string, style: TextRunStyle): HTMLSpanElement => {
      const span = document.createElement('span');
      span.className = 'note-run';
      applyRunStyleAttrs(span, style);
      span.appendChild(document.createTextNode(text));
      return span;
    };

    if (typingAnchor) {
      const before = this.sliceRuns(this.runs, 0, typingAnchor.caretOffset);
      const after = this.sliceRuns(this.runs, typingAnchor.caretOffset, totalLen);
      for (const run of before) {
        this.richInput.appendChild(createStyledSpan(run.text, run));
      }
      const anchorSpan = document.createElement('span');
      anchorSpan.className = 'note-run';
      applyRunStyleAttrs(anchorSpan, typingAnchor.format);
      anchorTextNode = document.createTextNode(ZWSP);
      anchorSpan.appendChild(anchorTextNode);
      this.richInput.appendChild(anchorSpan);
      for (const run of after) {
        this.richInput.appendChild(createStyledSpan(run.text, run));
      }
    } else {
      for (const run of this.runs) {
        this.richInput.appendChild(createStyledSpan(run.text, run));
      }
    }

    const plain = this.getPlainMessage();
    if (plain.endsWith('\n')) {
      const sentinel = document.createElement('br');
      sentinel.dataset.editorSentinel = 'true';
      this.richInput.appendChild(sentinel);
    }

    this.richInput.dataset.empty = plain.length === 0 ? 'true' : 'false';

    if (anchorTextNode) {
      this.richInput.focus();
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.setStart(anchorTextNode, 1);
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
  }

  private syncRunsFromDom(): void {
    const extracted = this.extractRunsFromNode(this.richInput, this.activeFormat);
    this.runs = compactTextRuns(extracted);
    this.draft.message = this.getPlainMessage();
    this.richInput.dataset.empty = this.draft.message.length === 0 ? 'true' : 'false';
    this.syncCounterAndLivePreview();
    this.clearError();
  }

  private extractRunsFromNode(
    node: Node,
    inheritedStyle: TextRunStyle,
  ): TextRun[] {
    const out: TextRun[] = [];
    const children = Array.from(node.childNodes);

    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (!child) continue;

      if (child.nodeType === Node.TEXT_NODE) {
        const rawText = (child.textContent ?? '').replace(ZWSP_REGEX, '');
        if (rawText.length > 0) {
          out.push({ text: normalizeLineEndings(rawText), ...inheritedStyle });
        }
        continue;
      }

      if (child.nodeType === Node.ELEMENT_NODE) {
        const elem = child as HTMLElement;
        const tag = elem.tagName.toUpperCase();
        if (tag === 'BR') {
          if (elem.dataset.editorSentinel === 'true') continue;
          out.push({ text: '\n', ...inheritedStyle });
          continue;
        }

        const nextStyle: TextRunStyle = elem.classList.contains('note-run')
          ? {
              bold: elem.getAttribute('data-note-bold') === 'true',
              italic: elem.getAttribute('data-note-italic') === 'true',
              underline: elem.getAttribute('data-note-underline') === 'true',
              color: (elem.getAttribute('data-note-color') as NoteInkColor) || 'ink',
              size: (elem.getAttribute('data-note-size') as NoteFontSize) || 'md',
            }
          : inheritedStyle;

        const isBlock = tag === 'DIV' || tag === 'P';
        if (isBlock && out.length > 0) {
          const prev = out[out.length - 1];
          if (prev && !prev.text.endsWith('\n')) {
            out.push({ text: '\n', ...inheritedStyle });
          }
        }

        out.push(...this.extractRunsFromNode(elem, nextStyle));
      }
    }

    return out;
  }

  private getCharacterSelectionRange(): { start: number; end: number } | null {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    if (!this.richInput.contains(range.startContainer) || !this.richInput.contains(range.endContainer)) {
      return null;
    }

    const start = this.computeOffsetInEditor(range.startContainer, range.startOffset);
    const end = this.computeOffsetInEditor(range.endContainer, range.endOffset);
    return {
      start: Math.min(start, end),
      end: Math.max(start, end),
    };
  }

  private computeOffsetInEditor(targetNode: Node, targetOffset: number): number {
    let offset = 0;
    let found = false;

    const walk = (node: Node): void => {
      if (found) return;
      if (node === targetNode) {
        if (node.nodeType === Node.TEXT_NODE) {
          const slice = (node.textContent ?? '').slice(0, targetOffset);
          offset += slice.replace(ZWSP_REGEX, '').length;
        } else {
          const children = Array.from(node.childNodes);
          for (let i = 0; i < targetOffset && i < children.length; i += 1) {
            const c = children[i];
            if (c) offset += this.measureNodeTextLength(c);
          }
        }
        found = true;
        return;
      }

      if (node.nodeType === Node.TEXT_NODE) {
        offset += (node.textContent ?? '').replace(ZWSP_REGEX, '').length;
        return;
      }

      if (node.nodeType === Node.ELEMENT_NODE) {
        const elem = node as HTMLElement;
        if (elem.tagName.toUpperCase() === 'BR') {
          if (elem.dataset.editorSentinel !== 'true') {
            offset += 1;
          }
          return;
        }
        for (const child of Array.from(node.childNodes)) {
          walk(child);
          if (found) return;
        }
      }
    };

    walk(this.richInput);
    return offset;
  }

  private measureNodeTextLength(node: Node): number {
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.textContent ?? '').replace(ZWSP_REGEX, '').length;
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const elem = node as HTMLElement;
      if (elem.tagName.toUpperCase() === 'BR') {
        return elem.dataset.editorSentinel === 'true' ? 0 : 1;
      }
      let len = 0;
      for (const child of Array.from(node.childNodes)) {
        len += this.measureNodeTextLength(child);
      }
      return len;
    }
    return 0;
  }

  private restoreCharacterSelection(start: number, end: number): void {
    const selection = window.getSelection();
    if (!selection) return;

    const startPos = this.resolveDomPosition(start);
    const endPos = this.resolveDomPosition(end);
    if (!startPos || !endPos) return;

    const range = document.createRange();
    range.setStart(startPos.node, startPos.offset);
    range.setEnd(endPos.node, endPos.offset);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  private resolveDomPosition(
    charIndex: number,
  ): { node: Node; offset: number } | null {
    let remaining = Math.max(0, charIndex);
    let lastTextNode: Text | null = null;

    const walk = (node: Node): { node: Node; offset: number } | null => {
      if (node.nodeType === Node.TEXT_NODE) {
        const textNode = node as Text;
        lastTextNode = textNode;
        const raw = textNode.textContent ?? '';
        let logicalSeen = 0;
        for (let i = 0; i < raw.length; i += 1) {
          if (raw[i] === ZWSP) continue;
          if (logicalSeen === remaining) {
            return { node: textNode, offset: i };
          }
          logicalSeen += 1;
        }
        if (logicalSeen === remaining) {
          return { node: textNode, offset: raw.length };
        }
        remaining -= logicalSeen;
        return null;
      }

      if (node.nodeType === Node.ELEMENT_NODE) {
        const elem = node as HTMLElement;
        if (elem.tagName.toUpperCase() === 'BR') {
          if (elem.dataset.editorSentinel === 'true') return null;
          if (remaining === 0) {
            const parent = elem.parentNode;
            if (!parent) return null;
            return { node: parent, offset: Array.from(parent.childNodes).indexOf(elem) };
          }
          remaining -= 1;
          return null;
        }
        for (const child of Array.from(node.childNodes)) {
          const hit = walk(child);
          if (hit) return hit;
        }
      }
      return null;
    };

    const hit = walk(this.richInput);
    if (hit) return hit;
    if (lastTextNode) {
      const t = lastTextNode as Text;
      return { node: t, offset: (t.textContent ?? '').length };
    }
    return { node: this.richInput, offset: 0 };
  }

  private syncToolbarFromSelection(): void {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return;
    const anchor = selection.anchorNode;
    if (!anchor || !this.richInput.contains(anchor)) return;

    const span =
      anchor.nodeType === Node.ELEMENT_NODE
        ? (anchor as HTMLElement).closest<HTMLElement>('.note-run')
        : anchor.parentElement?.closest<HTMLElement>('.note-run');

    if (span) {
      this.activeFormat = {
        bold: span.getAttribute('data-note-bold') === 'true',
        italic: span.getAttribute('data-note-italic') === 'true',
        underline: span.getAttribute('data-note-underline') === 'true',
        color: (span.getAttribute('data-note-color') as NoteInkColor) || 'ink',
        size: (span.getAttribute('data-note-size') as NoteFontSize) || 'md',
      };
      this.syncToolbarUI();
    }
  }

  private closeColorPopover(): void {
    this.colorPopoverEl.hidden = true;
    this.colorTriggerBtn.setAttribute('aria-expanded', 'false');
  }

  private syncToolbarUI(): void {
    this.boldBtn.setAttribute('aria-pressed', String(this.activeFormat.bold));
    this.italicBtn.setAttribute('aria-pressed', String(this.activeFormat.italic));
    this.underlineBtn.setAttribute('aria-pressed', String(this.activeFormat.underline));

    for (const [size, btn] of this.sizeButtons) {
      btn.setAttribute('aria-pressed', String(this.activeFormat.size === size));
    }

    const isCentered = this.align === 'center';
    this.alignToggleBtn.setAttribute('aria-pressed', String(isCentered));
    this.alignToggleBtn.setAttribute(
      'aria-label',
      isCentered ? 'Alinhar à esquerda' : 'Centralizar texto',
    );
    clearChildren(this.alignToggleBtn);
    this.alignToggleBtn.appendChild(
      isCentered ? createAlignCenterIcon(15) : createAlignLeftIcon(15),
    );

    const activeInk =
      INK_COLOR_OPTIONS.find((o) => o.id === this.activeFormat.color) ?? INK_COLOR_OPTIONS[0];
    this.colorTriggerBtn.style.setProperty(
      '--active-ink-color',
      activeInk?.swatch ?? '#22201c',
    );
    this.colorTriggerBtn.setAttribute(
      'title',
      `Cor do texto: ${activeInk?.label ?? 'Grafite'}`,
    );

    for (const [color, btn] of this.colorButtons) {
      btn.setAttribute('aria-pressed', String(this.activeFormat.color === color));
    }
    for (const [paper, btn] of this.paperButtons) {
      btn.setAttribute('aria-pressed', String(this.paper === paper));
    }
    this.notePadEl.setAttribute('data-note-paper', this.paper);
    this.livePreviewNoteEl.setAttribute('data-note-paper', this.paper);
  }

  private cancelAndClose(): void {
    if (this.isSavingEdit) return;
    this.closeColorPopover();
    if (this.element.open) {
      this.element.close();
    }
    this.options.onCancelDraft();
    this.returnFocusTo?.focus();
  }

  private async handleSubmit(): Promise<void> {
    if (this.isSavingEdit) return;
    this.syncRunsFromDom();

    const rawMsg = this.getPlainMessage();
    const check = validateMessage(rawMsg);
    if (!check.ok) {
      this.showError(check.errorMessage ?? 'Mensagem inválida.');
      this.richInput.focus();
      return;
    }

    const finalStyle = this.buildCurrentStyle(check.normalized);

    if (this.mode === 'edit' && this.editingNoteId) {
      this.isSavingEdit = true;
      this.submitBtn.disabled = true;
      this.submitBtn.textContent = 'Salvando...';

      let imageAction: NoteImageUpdate = { kind: 'keep' };
      if (this.draft.imageFile) {
        imageAction = { kind: 'replace', file: this.draft.imageFile };
      } else if (this.editingRemoveImage && this.editingOriginalImageUrl) {
        imageAction = { kind: 'remove' };
      }

      try {
        await this.options.onSaveEdit({
          noteId: this.editingNoteId,
          message: check.normalized,
          style: finalStyle,
          imageAction,
        });
        this.isSavingEdit = false;
        this.submitBtn.textContent = 'Salvar alterações';
        if (this.element.open) {
          this.element.close();
        }
        this.resetDraft();
      } catch (err) {
        this.isSavingEdit = false;
        this.submitBtn.disabled = false;
        this.submitBtn.textContent = 'Salvar alterações';
        this.showError(
          err instanceof Error
            ? err.message
            : 'Não foi possível salvar as alterações.',
        );
      }
      return;
    }

    if (this.element.open) {
      this.element.close();
    }

    this.options.onStartPlacement({
      message: check.normalized,
      style: finalStyle,
      imageFile: this.draft.imageFile,
      imagePreviewUrl: this.draft.imagePreviewUrl,
    });
  }

  private async handleFileSelection(): Promise<void> {
    const file = this.fileInput.files?.[0] ?? null;
    this.fileInput.value = '';
    if (!file) return;

    this.clearError();

    if (file.size > MAX_IMAGE_BYTES) {
      this.showError('A imagem ultrapassa o limite máximo de 5 MB.');
      return;
    }

    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const inspection = inspectRasterImage(bytes);
      if (!inspection.ok) {
        this.showError(inspection.message);
        return;
      }

      if (this.draft.imagePreviewUrl) {
        URL.revokeObjectURL(this.draft.imagePreviewUrl);
      }

      this.draft.imageFile = file;
      this.draft.imagePreviewUrl = URL.createObjectURL(file);
      this.editingRemoveImage = false;
      this.renderAttachmentPreview();
      this.syncCounterAndLivePreview();
    } catch {
      this.showError('Não foi possível ler o arquivo de imagem selecionado.');
    }
  }

  private clearImage(): void {
    if (this.draft.imagePreviewUrl) {
      URL.revokeObjectURL(this.draft.imagePreviewUrl);
    }
    this.draft.imageFile = null;
    this.draft.imagePreviewUrl = null;
    if (this.mode === 'edit' && this.editingOriginalImageUrl) {
      this.editingRemoveImage = true;
    }
    this.fileInput.value = '';
    this.renderAttachmentPreview();
    this.syncCounterAndLivePreview();
  }

  private renderAttachmentPreview(): void {
    clearChildren(this.previewContainer);
    const activeUrl = this.getEffectiveImageUrl();
    if (!activeUrl) {
      this.previewContainer.hidden = true;
      return;
    }

    const fileName = this.draft.imageFile
      ? this.draft.imageFile.name
      : 'Imagem anexada atualmente';
    const sizeText = this.draft.imageFile
      ? (() => {
          const sizeKb = Math.max(1, Math.round(this.draft.imageFile.size / 1024));
          return sizeKb >= 1024 ? `${(sizeKb / 1024).toFixed(1)} MB` : `${sizeKb} KB`;
        })()
      : 'Mantida ao salvar';

    const removeBtn = el(
      'button',
      {
        type: 'button',
        class: 'ui-btn',
        'aria-label': 'Remover imagem anexada',
      },
      ['Remover'],
    );
    removeBtn.addEventListener('click', () => {
      this.clearImage();
      this.attachBtn.focus();
    });

    const box = el('div', { class: 'image-preview-box' }, [
      el('img', {
        src: activeUrl,
        alt: 'Pré-visualização da imagem anexada',
        class: 'image-preview-thumb',
      }),
      el('div', { class: 'image-preview-info' }, [
        el('p', { class: 'image-preview-name' }, [fileName]),
        el('span', {}, [sizeText]),
      ]),
      removeBtn,
    ]);

    this.previewContainer.appendChild(box);
    this.previewContainer.hidden = false;
  }

  private syncCounterAndLivePreview(): void {
    const plain = this.getPlainMessage();
    const count = countUserChars(plain);
    this.counterEl.textContent = `${count} de ${MAX_MESSAGE_CHARS} caracteres`;
    if (count > MAX_MESSAGE_CHARS) {
      this.showError(`O recado pode ter no máximo ${MAX_MESSAGE_CHARS} caracteres (${count}/${MAX_MESSAGE_CHARS}).`);
    }
    this.submitBtn.disabled =
      this.isSavingEdit || count === 0 || count > MAX_MESSAGE_CHARS;

    // Atualiza a prévia 1:1 do post-it exatamente como ficará na cortiça
    const activeImg = this.getEffectiveImageUrl();
    this.livePreviewTextEl.className = activeImg
      ? 'note-preview-text note-preview-text--with-photo'
      : 'note-preview-text';

    if (plain.trim().length === 0) {
      clearChildren(this.livePreviewTextEl);
      this.livePreviewTextEl.setAttribute('data-note-align', this.align);
      this.livePreviewTextEl.appendChild(
        el('span', { class: 'editor-preview-placeholder' }, ['Seu recado aparece aqui...']),
      );
    } else {
      renderFormattedNoteText(this.livePreviewTextEl, plain, this.buildCurrentStyle());
    }

    if (activeImg) {
      this.livePreviewPhotoImg.src = activeImg;
      this.livePreviewPhotoWrap.hidden = false;
    } else {
      this.livePreviewPhotoWrap.hidden = true;
      this.livePreviewPhotoImg.removeAttribute('src');
    }
  }

  private showError(message: string): void {
    this.errorEl.textContent = message;
    this.errorEl.hidden = false;
  }

  private clearError(): void {
    this.errorEl.textContent = '';
    this.errorEl.hidden = true;
  }
}
