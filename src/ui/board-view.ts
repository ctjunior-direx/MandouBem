import { clearChildren, el, renderFormattedNoteText } from '../lib/dom';
import { prefersReducedMotion } from '../lib/motion';
import {
  playCelebrateSound,
  playPaperLiftSound,
  playPinTackSound,
} from '../lib/sound';
import { getNotePaperColor } from '../shared/text-rules';
import {
  BOARD_H,
  BOARD_W,
  describeBoardRegion,
  evaluateBoardPlacement,
  findVacantSpots,
  getVisibleLayerCount,
  PIN_CENTER_OFFSET_Y,
  type PlacementEvaluation,
  type PlacementEvaluationOptions,
} from '../shared/board-geometry';
import type {
  CreateNotePlacement,
  DraftNote,
  NoteDTO,
  NotePlacement,
  NoteStyle,
  StackDTO,
} from '../shared/types';
import {
  createChevronDownIcon,
  createCloseIcon,
  createMoveIcon,
  createNextIcon,
  createWritePaperPencilIcon,
} from './icons';

export interface BoardViewOptions {
  onOpenStack: (stack: StackDTO, trigger: HTMLElement) => void;
  onCommitPlacement: (placement: CreateNotePlacement) => Promise<void>;
  onCommitMove: (note: NoteDTO, placement: NotePlacement) => Promise<void>;
  onCommitMoveStack?: (stack: StackDTO, placement: NotePlacement) => Promise<void>;
  onReturnToEditor: (draft: DraftNote) => void;
  onCancelMove?: (sourceStackId: string) => void;
}

interface CycleTarget {
  x: number;
  y: number;
}

type PlacementSession =
  | { mode: 'create'; draft: DraftNote }
  | {
      mode: 'move';
      note: NoteDTO;
      sourceStackId: string;
      isSingleNoteStack: boolean;
      originX: number;
      originY: number;
    }
  | {
      mode: 'move-stack';
      stack: StackDTO;
      frontNote: NoteDTO;
      sourceStackId: string;
      originX: number;
      originY: number;
    };

type CompactDropTarget =
  | { kind: 'new-stack'; x: number; y: number; slotEl: HTMLElement }
  | { kind: 'merge-stack'; stackId: string; targetZone: 'pin' | 'edge' }
  | { kind: 'invalid-body'; stackId: string }
  | { kind: 'invalid-self'; stackId: string }
  | { kind: 'invalid-outside' };

interface PendingLiftDrag {
  note: NoteDTO;
  stack: StackDTO;
  startX: number;
  startY: number;
}

const DRAG_LIFT_THRESHOLD_PX = 8;

export class BoardView {
  readonly frameElement: HTMLDivElement;
  readonly boardElement: HTMLDivElement;
  readonly bannerElement: HTMLDivElement;

  private stacks: StackDTO[] = [];
  private hasPlayedInitialEntry = false;
  private isLoading = true;
  private boardError: string | null = null;

  private session: PlacementSession | null = null;
  private isSubmitting = false;
  private isPointerDragging = false;
  private suppressNextBoardClick = false;
  private suppressNextStackClick = false;
  private lastCompactMode = false;
  private pendingLift: PendingLiftDrag | null = null;

  private cursorX = BOARD_W / 2;
  private cursorY = BOARD_H / 2;
  private lastGhostClientX: number | null = null;
  private ghostTiltDeg = -1.4;
  private currentEval: PlacementEvaluation = { kind: 'invalid-outside' };
  private compactDragTarget: CompactDropTarget = { kind: 'invalid-outside' };
  private cycleIndex = 0;

  private ghostEl: HTMLDivElement | null = null;
  private compactFloatEl: HTMLDivElement | null = null;
  private statusTextEl: HTMLSpanElement | null = null;
  private stackNodes = new Map<string, HTMLElement>();
  private readonly options: BoardViewOptions;

  private readonly boundWindowPointerMove: (e: PointerEvent) => void;
  private readonly boundWindowPointerUp: (e: PointerEvent) => void;
  private readonly boundWindowPointerCancel: () => void;
  private readonly boundLiftPointerMove: (e: PointerEvent) => void;
  private readonly boundLiftPointerUp: () => void;
  private readonly boundWindowKeyDown: (e: KeyboardEvent) => void;
  private readonly boundWindowResize: () => void;

  constructor(options: BoardViewOptions) {
    this.options = options;

    this.bannerElement = el('div', {
      class: 'scene-banner',
      role: 'region',
      'aria-label': 'Orientações de posicionamento no mural',
      hidden: true,
    });

    this.boardElement = el('div', {
      class: 'cork-board',
      role: 'region',
      'aria-label': 'Mural de cortiça Mandou Bem',
    });

    this.frameElement = el('div', { class: 'board-frame-outer' }, [
      el('div', { class: 'board-frame-inner' }, [this.boardElement]),
    ]);

    this.boundWindowPointerMove = (e) => this.handlePointerMove(e);
    this.boundWindowPointerUp = (e) => this.handlePointerUp(e);
    this.boundWindowPointerCancel = () => this.cancelActiveDrag();
    this.boundLiftPointerMove = (e) => this.handleLiftPointerMove(e);
    this.boundLiftPointerUp = () => this.clearPendingLift();
    this.boundWindowKeyDown = (e) => this.handlePlacementKeyDown(e);
    this.boundWindowResize = () => this.handleViewportResize();

    this.boardElement.addEventListener('pointermove', (e) => {
      if (!this.session || this.isSubmitting || this.isCompactViewport()) return;
      this.updateCursorFromClientPoint(e.clientX, e.clientY);
    });

    this.boardElement.addEventListener('click', (e) => {
      if (!this.session || this.isSubmitting || this.isCompactViewport()) return;
      if (this.suppressNextBoardClick) {
        this.suppressNextBoardClick = false;
        return;
      }
      if (this.isPointerDragging) return;
      this.updateCursorFromClientPoint(e.clientX, e.clientY);
      void this.tryCommitCurrentEvaluation();
    });

    window.addEventListener('resize', this.boundWindowResize);
  }

  setLoading(loading: boolean): void {
    this.isLoading = loading;
    this.renderBoard();
  }

  setBoardError(message: string | null): void {
    this.boardError = message;
    this.renderBoard();
  }

  setStacks(stacks: StackDTO[]): void {
    this.stacks = stacks;
    this.renderBoard();
  }

  isPlacing(): boolean {
    return this.session !== null;
  }

  getPlacementMode(): 'create' | 'move' | 'move-stack' | null {
    return this.session?.mode ?? null;
  }

  focusStack(stackId: string): void {
    const node = this.stackNodes.get(stackId);
    const btn = node?.querySelector<HTMLElement>('button');
    btn?.focus();
  }

  startPlacement(draft: DraftNote): void {
    this.beginSession({ mode: 'create', draft });
  }

  startMoveNote(
    note: NoteDTO,
    stack: StackDTO,
    initialDragPoint?: { clientX: number; clientY: number },
  ): void {
    this.beginSession(
      {
        mode: 'move',
        note,
        sourceStackId: stack.id,
        isSingleNoteStack: stack.count === 1,
        originX: stack.x,
        originY: stack.y,
      },
      initialDragPoint,
    );
  }

  startMoveStack(
    stack: StackDTO,
    initialDragPoint?: { clientX: number; clientY: number },
  ): void {
    const frontNote = stack.notes[0];
    if (!frontNote) return;
    if (stack.count <= 1) {
      this.startMoveNote(frontNote, stack, initialDragPoint);
      return;
    }
    this.beginSession(
      {
        mode: 'move-stack',
        stack,
        frontNote,
        sourceStackId: stack.id,
        originX: stack.x,
        originY: stack.y,
      },
      initialDragPoint,
    );
  }

  exitPlacement(): void {
    this.clearPendingLift();
    this.session = null;
    this.isSubmitting = false;
    this.stopPointerDrag();
    this.boardElement.classList.remove('is-placing');
    this.boardElement.removeAttribute('tabindex');
    window.removeEventListener('keydown', this.boundWindowKeyDown);
    this.bannerElement.hidden = true;
    clearChildren(this.bannerElement);
    this.statusTextEl = null;
    this.ghostEl = null;
    this.lastGhostClientX = null;
    this.ghostTiltDeg = -1.4;
    this.renderBoard();
  }

  showPlacementError(message: string): void {
    this.isSubmitting = false;
    this.bannerElement.dataset.status = 'critical';
    if (this.statusTextEl) {
      this.statusTextEl.textContent = message;
    }
  }

  isSessionActive(): boolean {
    return this.session !== null;
  }

  playPlacedAnimation(stackId: string, options?: { celebrate?: boolean }): void {
    playPinTackSound();
    if (options?.celebrate) {
      playCelebrateSound();
    }
    if (prefersReducedMotion()) return;
    const node = this.stackNodes.get(stackId);
    if (!node) return;
    node.classList.remove('is-entering', 'is-just-placed');
    void node.offsetWidth;
    node.classList.add('is-just-placed');

    if (options?.celebrate) {
      this.spawnCelebrationBurst(node);
    }
  }

  private spawnCelebrationBurst(stackNode: HTMLElement): void {
    if (typeof document === 'undefined' || typeof stackNode.appendChild !== 'function') {
      return;
    }
    const burst = el('div', {
      class: 'note-confetti-burst',
      'aria-hidden': 'true',
    });

    const COLORS = ['#fde047', '#f6c453', '#f58634', '#39646a', '#fffbeb'] as const;
    const PARTICLE_COUNT = 14;
    for (let i = 0; i < PARTICLE_COUNT; i += 1) {
      const angle = (Math.PI * 2 * i) / PARTICLE_COUNT + ((i % 3) - 1) * 0.14;
      const dist = 34 + (i % 4) * 14;
      const dx = Math.round(Math.cos(angle) * dist);
      const dy = Math.round(Math.sin(angle) * dist - 14);
      const rot = (i % 2 === 0 ? 1 : -1) * (120 + (i % 4) * 55);
      const delay = (i % 4) * 24;
      const shape = i % 3 === 0 ? 'sparkle' : i % 3 === 1 ? 'dot' : 'ribbon';

      const particle = el('span', {
        class: `note-confetti-piece note-confetti-piece--${shape}`,
      });
      particle.style.setProperty('--dx', `${dx}px`);
      particle.style.setProperty('--dy', `${dy}px`);
      particle.style.setProperty('--rot', `${rot}deg`);
      particle.style.setProperty('--delay', `${delay}ms`);
      particle.style.setProperty('--confetti-color', COLORS[i % COLORS.length] ?? '#f6c453');
      burst.appendChild(particle);
    }

    stackNode.appendChild(burst);
    window.setTimeout(() => {
      if (typeof burst.remove === 'function') {
        burst.remove();
      } else if (burst.parentNode) {
        burst.parentNode.removeChild(burst);
      }
    }, 860);
  }

  playRevealAnimation(stackId: string): void {
    if (prefersReducedMotion()) return;
    const node = this.stackNodes.get(stackId);
    if (!node) return;
    node.classList.remove('is-revealing');
    void node.offsetWidth;
    node.classList.add('is-revealing');
  }

  async playRemoveStackAnimation(stackId: string): Promise<void> {
    if (prefersReducedMotion()) return;
    const node = this.stackNodes.get(stackId);
    if (!node) return;
    node.classList.add('is-removing');
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, 220);
    });
  }

  private beginSession(
    nextSession: PlacementSession,
    initialDragPoint?: { clientX: number; clientY: number },
  ): void {
    this.clearPendingLift();
    this.session = nextSession;
    this.isSubmitting = false;
    this.isPointerDragging = false;
    this.suppressNextBoardClick = false;
    this.lastCompactMode = this.isCompactViewport();
    this.cycleIndex = 0;

    const targets = this.buildCycleTargets();
    const first = targets[0];
    if (first) {
      this.cursorX = first.x;
      this.cursorY = first.y;
    } else {
      this.cursorX = BOARD_W / 2;
      this.cursorY = BOARD_H / 2;
    }

    this.currentEval = evaluateBoardPlacement(
      this.cursorX,
      this.cursorY,
      this.stacks,
      this.getEvaluationOptions(),
    );
    this.boardElement.classList.add('is-placing');
    if (this.lastCompactMode) {
      this.boardElement.removeAttribute('tabindex');
    } else {
      this.boardElement.setAttribute('tabindex', '0');
    }

    window.addEventListener('keydown', this.boundWindowKeyDown);
    this.renderPlacementBanner();
    this.renderBoard();
    this.updatePlacementVisuals();

    if (initialDragPoint) {
      playPaperLiftSound();
      this.startPointerDrag(initialDragPoint.clientX, initialDragPoint.clientY);
    } else {
      playPaperLiftSound();
      this.focusInitialPlacementTarget();
    }
  }

  private getSessionMessage(): string {
    if (!this.session) return '';
    if (this.session.mode === 'create') return this.session.draft.message;
    if (this.session.mode === 'move-stack') return this.session.frontNote.message;
    return this.session.note.message;
  }

  private getSessionStyle(): NoteStyle | undefined {
    if (!this.session) return undefined;
    if (this.session.mode === 'create') return this.session.draft.style;
    if (this.session.mode === 'move-stack') return this.session.frontNote.style;
    return this.session.note.style;
  }

  private getSessionImageUrl(): string | null {
    if (!this.session) return null;
    if (this.session.mode === 'create') return this.session.draft.imagePreviewUrl;
    if (this.session.mode === 'move-stack') return this.session.frontNote.imageUrl;
    return this.session.note.imageUrl;
  }

  private getEvaluationOptions(): PlacementEvaluationOptions {
    if (!this.session || this.session.mode === 'create') {
      return {};
    }
    const opts: PlacementEvaluationOptions = {
      disallowMergeStackId: this.session.sourceStackId,
    };
    if (this.session.mode === 'move-stack' || this.session.isSingleNoteStack) {
      opts.ignoreCollisionStackId = this.session.sourceStackId;
      opts.noopOrigin = { x: this.session.originX, y: this.session.originY };
    }
    return opts;
  }

  private getVacantSpotsForSession(maxResults: number): Array<{ x: number; y: number }> {
    const moveSession =
      this.session && this.session.mode !== 'create' ? this.session : null;
    const movesWholeStack =
      moveSession !== null &&
      (moveSession.mode === 'move-stack' || moveSession.isSingleNoteStack);
    const collisionStacks = movesWholeStack
      ? this.stacks.filter((s) => s.id !== moveSession.sourceStackId)
      : this.stacks;

    const raw = findVacantSpots(collisionStacks, maxResults + 2);
    if (!movesWholeStack || !moveSession) {
      return raw.slice(0, maxResults);
    }
    // Exclui a coordenada original no-op ao mover pilha inteira / pilha única
    return raw
      .filter(
        (spot) =>
          Math.abs(spot.x - moveSession.originX) >= 12 ||
          Math.abs(spot.y - moveSession.originY) >= 12,
      )
      .slice(0, maxResults);
  }

  private isCompactViewport(): boolean {
    return window.matchMedia('(max-width: 767px)').matches;
  }

  /**
   * Re-sincroniza banner, mural, cursor, foco e arraste em redimensionamentos
   * (inclusive cruzando o breakpoint de 768px) preservando integralmente o rascunho ou movimento.
   */
  private handleViewportResize(): void {
    const compactNow = this.isCompactViewport();
    if (!this.session) {
      if (compactNow !== this.lastCompactMode) {
        this.lastCompactMode = compactNow;
        this.renderBoard();
      }
      return;
    }

    const modeChanged = compactNow !== this.lastCompactMode;
    this.lastCompactMode = compactNow;

    if (this.isPointerDragging) {
      this.stopPointerDrag();
    }

    if (compactNow) {
      this.boardElement.removeAttribute('tabindex');
    } else {
      this.boardElement.setAttribute('tabindex', '0');
    }

    this.currentEval = evaluateBoardPlacement(
      this.cursorX,
      this.cursorY,
      this.stacks,
      this.getEvaluationOptions(),
    );
    this.renderPlacementBanner();
    this.renderBoard();
    this.updatePlacementVisuals();

    if (modeChanged || !document.activeElement || !document.contains(document.activeElement)) {
      this.focusInitialPlacementTarget();
    }
  }

  private focusInitialPlacementTarget(): void {
    if (!this.session) return;
    if (this.isCompactViewport()) {
      const firstTarget = this.boardElement.querySelector<HTMLElement>(
        '.cork-vacant-slot, .stack-pin-target, .stack-edge-target',
      );
      if (firstTarget) {
        firstTarget.focus();
      } else {
        this.bannerElement.querySelector<HTMLElement>('button')?.focus();
      }
      return;
    }
    this.boardElement.focus({ preventScroll: true });
  }

  private buildCycleTargets(): CycleTarget[] {
    const targets: CycleTarget[] = [];
    const vacant = this.getVacantSpotsForSession(8);
    for (const spot of vacant) {
      targets.push({ x: spot.x, y: spot.y });
    }
    const excludedStackId =
      this.session && this.session.mode !== 'create' ? this.session.sourceStackId : null;
    for (const stack of this.stacks) {
      if (stack.id === excludedStackId) continue;
      targets.push({ x: stack.x, y: stack.y + PIN_CENTER_OFFSET_Y });
    }
    return targets;
  }

  private cancelCurrentSession(): void {
    if (!this.session || this.isSubmitting) return;
    const current = this.session;
    this.exitPlacement();
    if (current.mode === 'create') {
      this.options.onReturnToEditor(current.draft);
    } else {
      this.options.onCancelMove?.(current.sourceStackId);
      this.focusStack(current.sourceStackId);
    }
  }

  private renderPlacementBanner(): void {
    clearChildren(this.bannerElement);
    if (!this.session) {
      this.bannerElement.hidden = true;
      return;
    }

    this.bannerElement.hidden = false;
    this.bannerElement.dataset.status = 'on-track';

    const compact = this.isCompactViewport();
    const isMoveStack = this.session.mode === 'move-stack';
    const isMove = this.session.mode === 'move' || isMoveStack;
    const stackCount = this.session.mode === 'move-stack' ? this.session.stack.count : 1;
    const message = this.getSessionMessage();
    const previewSnippet = isMoveStack
      ? `Pilha (${stackCount})`
      : message.length > 28
        ? `${message.slice(0, 28)}…`
        : message;

    const heldPaperBtn = el(
      'button',
      {
        type: 'button',
        class: 'held-paper-chip',
        'data-note-paper': getNotePaperColor(this.getSessionStyle()),
        'aria-label': isMoveStack
          ? `Segurar e arrastar pilha inteira (${stackCount} recados)`
          : isMove
            ? 'Segurar e arrastar recado para reposicionar em um espaço livre ou outra pilha'
            : 'Segurar e arrastar recado para um espaço livre ou alfinete no mural',
      },
      [previewSnippet],
    );

    heldPaperBtn.addEventListener('pointerdown', (e) => {
      if (this.isSubmitting) return;
      e.preventDefault();
      this.startPointerDrag(e.clientX, e.clientY);
    });

    const defaultHint = isMoveStack
      ? compact
        ? `Movendo pilha inteira (${stackCount} recados): toque em um espaço livre ou em outra pilha para juntar. Esc cancela.`
        : `Movendo pilha inteira (${stackCount} recados): solte em um espaço livre ou sobre outra pilha para juntar todos. Esc cancela.`
      : isMove
        ? compact
          ? 'Movendo recado: toque em um espaço livre ou sobre outro post-it para empilhar. Esc cancela.'
          : 'Movendo recado: passe o mouse sobre outro post-it para empilhar ou clique em um espaço livre. Setas movem, [ ] alternam alvos, Enter confirma e Esc cancela.'
        : compact
          ? 'Arraste o papel ou toque em um espaço livre na cortiça ou sobre outro post-it para empilhar. Esc volta ao editor.'
          : 'Passe o mouse sobre um post-it existente para empilhar ou clique em um espaço livre. Setas movem, [ ] alternam alvos, Enter confirma e Esc volta ao editor.';

    this.statusTextEl = el(
      'span',
      {
        'aria-live': 'polite',
      },
      [defaultHint],
    );

    const cancelLabel = isMove
      ? 'Cancelar movimentação (Esc)'
      : 'Voltar ao editor (Esc)';
    const backIconBtn = el(
      'button',
      {
        type: 'button',
        class: 'ui-icon-btn',
        'aria-label': cancelLabel,
        title: cancelLabel,
      },
      [createCloseIcon()],
    );
    backIconBtn.addEventListener('click', () => {
      this.cancelCurrentSession();
    });

    const leftGroup = el('div', { class: 'held-paper-dock' }, [
      heldPaperBtn,
      this.statusTextEl,
    ]);

    this.bannerElement.append(leftGroup, backIconBtn);
  }

  private renderBoard(): void {
    clearChildren(this.boardElement);
    this.stackNodes.clear();
    this.ghostEl = null;

    if (this.isLoading) {
      this.boardElement.appendChild(
        el('div', { class: 'board-state-overlay' }, [
          el('div', { class: 'board-state-card', role: 'status' }, [
            el('p', {}, ['Carregando recados do mural...']),
          ]),
        ]),
      );
      return;
    }

    if (this.boardError) {
      this.boardElement.appendChild(
        el('div', { class: 'board-state-overlay' }, [
          el('div', { class: 'board-state-card', role: 'alert' }, [
            el('p', {}, [this.boardError]),
          ]),
        ]),
      );
      return;
    }

    if (this.stacks.length === 0 && !this.session) {
      this.boardElement.appendChild(
        el('div', { class: 'board-state-overlay' }, [
          el('div', { class: 'board-state-card' }, [
            el('span', { class: 'board-state-badge', 'aria-hidden': 'true' }, [
              createWritePaperPencilIcon(),
            ]),
            el('p', {}, [
              'O mural está livre. Use o botão de papel e lápis abaixo para colocar o primeiro recado.',
            ]),
            el('span', { class: 'board-state-hint-arrow', 'aria-hidden': 'true' }, [
              createChevronDownIcon(18),
            ]),
          ]),
        ]),
      );
      return;
    }

    const animateEntry = !this.hasPlayedInitialEntry && !prefersReducedMotion();
    const compact = this.isCompactViewport();
    const placing = this.session !== null;
    const movingSourceStackId =
      this.session && this.session.mode !== 'create' ? this.session.sourceStackId : null;

    // No modo compacto em posicionamento/movimentação, renderiza espaços livres selecionáveis diretamente na cortiça
    if (placing && compact) {
      const vacantSpots = this.getVacantSpotsForSession(6);
      vacantSpots.forEach((spot) => {
        const regionLabel = describeBoardRegion(spot.x, spot.y);
        const actionDesc =
          this.session?.mode === 'move'
            ? `Espaço livre na cortiça: ${regionLabel}. Ativar para mover o recado para este local`
            : `Espaço livre na cortiça: ${regionLabel}. Ativar para criar nova pilha neste local`;
        const slotBtn = el(
          'button',
          {
            type: 'button',
            class: 'cork-vacant-slot',
            'data-vacant-x': String(spot.x),
            'data-vacant-y': String(spot.y),
            'aria-label': actionDesc,
          },
          [
            el('span', { class: 'cork-vacant-slot-pin', 'aria-hidden': 'true' }),
            el('span', {}, [regionLabel]),
          ],
        );
        slotBtn.addEventListener('click', () => {
          if (this.isSubmitting) return;
          void this.commitActivePlacement({ kind: 'new-stack', x: spot.x, y: spot.y });
        });
        this.boardElement.appendChild(slotBtn);
      });
    }

    this.stacks.forEach((stack, index) => {
      const frontNote = stack.notes[0];
      if (!frontNote) return;

      const isSelfMoveSource = movingSourceStackId === stack.id;
      const canLiftFromBoard = !placing && stack.notes.some((n) => n.isOwned);

      const classes = ['note-stack'];
      if (animateEntry) classes.push('is-entering');
      if (placing && compact) classes.push('is-placing-compact');
      if (isSelfMoveSource) classes.push('is-moving-source');

      const wrapper = el('article', {
        class: classes.join(' '),
        'data-stack-id': stack.id,
        'data-movable': canLiftFromBoard ? 'true' : undefined,
      });

      wrapper.style.setProperty('--stack-x', String((stack.x / BOARD_W) * 100));
      wrapper.style.setProperty('--stack-y', String((stack.y / BOARD_H) * 100));
      wrapper.style.setProperty('--stack-rot', `${stack.rotation}deg`);
      if (animateEntry) {
        wrapper.style.setProperty('--reveal-index', String(Math.min(index, 5)));
      }

      const frontPaper = getNotePaperColor(frontNote.style);
      const visibleLayers = getVisibleLayerCount(stack.count);
      if (visibleLayers >= 3) {
        wrapper.appendChild(
          el('div', {
            class: 'note-layer-back note-layer-back--2',
            'data-note-paper': getNotePaperColor(stack.notes[2]?.style),
            'aria-hidden': 'true',
          }),
        );
      }
      if (visibleLayers >= 2) {
        wrapper.appendChild(
          el('div', {
            class: 'note-layer-back note-layer-back--1',
            'data-note-paper': getNotePaperColor(stack.notes[1]?.style),
            'aria-hidden': 'true',
          }),
        );
      }

      const hasImage = Boolean(frontNote.imageUrl);
      const previewText = el('p', {
        class: hasImage ? 'note-preview-text note-preview-text--with-photo' : 'note-preview-text',
      });
      renderFormattedNoteText(previewText, frontNote.message, frontNote.style);

      const cardChildren: Node[] = [previewText];
      if (frontNote.imageUrl) {
        const photoWrap = el('div', {
          class: 'note-card-photo-wrap',
          'aria-hidden': 'true',
        });
        const photoImg = el('img', {
          src: frontNote.imageUrl,
          alt: '',
          class: 'note-card-photo',
          loading: 'lazy',
        });
        photoImg.addEventListener('error', () => {
          photoWrap.hidden = true;
        });
        photoWrap.appendChild(photoImg);
        cardChildren.push(photoWrap);
      }
      if (canLiftFromBoard) {
        cardChildren.push(
          el(
            'span',
            { class: 'note-move-affordance', 'aria-hidden': 'true' },
            [createMoveIcon(11)],
          ),
        );
      }

      if (placing && compact) {
        if (isSelfMoveSource) {
          // Pilha de origem do movimento não aceita auto-empilhamento
          const selfBodyArea = el(
            'div',
            {
              class: 'note-paper-body-invalid note-paper-front',
              'data-note-paper': frontPaper,
              'data-invalid-self': stack.id,
            },
            cardChildren,
          );
          selfBodyArea.addEventListener('click', () => {
            this.reportCompactInvalidSelf(stack.id);
          });
          wrapper.appendChild(selfBodyArea);
          wrapper.appendChild(
            el('span', {
              class: 'stack-pin',
              'data-pin-color': stack.pinColor,
              'aria-hidden': 'true',
            }),
          );
        } else {
          // No modo compacto, tocar sobre o post-it existente também empilha diretamente nele
          const mergeBodyBtn = el(
            'button',
            {
              type: 'button',
              class: 'note-stack-trigger note-paper-front note-paper-merge-target',
              'data-note-paper': frontPaper,
              'data-merge-stack-id': stack.id,
              'data-merge-zone': 'edge',
              'aria-label': `Empilhar neste post-it (${stack.count} ${stack.count === 1 ? 'recado' : 'recados'})`,
            },
            cardChildren,
          );
          mergeBodyBtn.addEventListener('click', () => {
            if (this.isSubmitting) return;
            void this.commitActivePlacement({
              kind: 'merge-stack',
              stackId: stack.id,
              targetZone: 'edge',
            });
          });
          wrapper.appendChild(mergeBodyBtn);

          // Alvo dedicado >= 44x44px no alfinete
          const pinTargetBtn = el(
            'button',
            {
              type: 'button',
              class: 'stack-pin-target',
              'data-merge-stack-id': stack.id,
              'data-merge-zone': 'pin',
              'aria-label': `Empilhar no alfinete desta pilha (${stack.count} ${stack.count === 1 ? 'recado' : 'recados'})`,
            },
            [
              el('span', {
                class: 'stack-pin',
                'data-pin-color': stack.pinColor,
                'aria-hidden': 'true',
              }),
            ],
          );
          pinTargetBtn.addEventListener('click', () => {
            if (this.isSubmitting) return;
            void this.commitActivePlacement({
              kind: 'merge-stack',
              stackId: stack.id,
              targetZone: 'pin',
            });
          });
          wrapper.appendChild(pinTargetBtn);

          // Alvo dedicado >= 44px na borda/aba exposta
          const edgeTargetBtn = el(
            'button',
            {
              type: 'button',
              class: 'stack-edge-target',
              'data-merge-stack-id': stack.id,
              'data-merge-zone': 'edge',
              'aria-label': `Empilhar na borda exposta desta pilha (${stack.count} ${stack.count === 1 ? 'recado' : 'recados'})`,
            },
            [createNextIcon()],
          );
          edgeTargetBtn.addEventListener('click', () => {
            if (this.isSubmitting) return;
            void this.commitActivePlacement({
              kind: 'merge-stack',
              stackId: stack.id,
              targetZone: 'edge',
            });
          });
          wrapper.appendChild(edgeTargetBtn);
        }
      } else {
        const moveHint = canLiftFromBoard ? ' Arraste para mover.' : '';
        const triggerLabel =
          stack.count > 1
            ? `Abrir pilha com ${stack.count} recados. Frente: ${frontNote.message}.${moveHint}`
            : `Abrir recado: ${frontNote.message}.${moveHint}`;

        const triggerBtn = el(
          'button',
          {
            type: 'button',
            class: 'note-stack-trigger note-paper-front',
            'data-note-paper': frontPaper,
            'aria-label': triggerLabel,
            tabindex: placing ? '-1' : undefined,
          },
          cardChildren,
        );

        // Arraste direto da frente do mural para recados autorais (com limiar de 8px para nunca conflitar com clique de leitura)
        if (canLiftFromBoard) {
          triggerBtn.addEventListener('pointerdown', (e) => {
            if (this.session || this.isSubmitting) return;
            if (e.button !== 0 && e.pointerType === 'mouse') return;
            this.startPendingLift(frontNote, stack, e.clientX, e.clientY);
          });
        }

        triggerBtn.addEventListener('click', (e) => {
          if (this.suppressNextStackClick) {
            this.suppressNextStackClick = false;
            e.stopPropagation();
            return;
          }
          if (this.session) {
            return;
          }
          e.stopPropagation();
          this.options.onOpenStack(stack, triggerBtn);
        });

        wrapper.appendChild(triggerBtn);

        wrapper.appendChild(
          el('span', {
            class: 'stack-pin',
            'data-pin-color': stack.pinColor,
            'aria-hidden': 'true',
          }),
        );
      }

      if (stack.count > 1) {
        wrapper.appendChild(
          el(
            'span',
            {
              class: 'stack-count-badge',
              'aria-hidden': 'true',
            },
            [String(stack.count)],
          ),
        );
      }

      this.stackNodes.set(stack.id, wrapper);
      this.boardElement.appendChild(wrapper);
    });

    if (this.stacks.length > 0) {
      this.hasPlayedInitialEntry = true;
    }

    if (this.session && !compact) {
      const ghostImageUrl = this.getSessionImageUrl();
      const ghostText = el('p', {
        class: ghostImageUrl
          ? 'note-preview-text note-preview-text--with-photo'
          : 'note-preview-text',
      });
      renderFormattedNoteText(ghostText, this.getSessionMessage(), this.getSessionStyle());

      const ghostPaperChildren: Node[] = [ghostText];
      if (ghostImageUrl) {
        ghostPaperChildren.push(
          el('div', { class: 'note-card-photo-wrap', 'aria-hidden': 'true' }, [
            el('img', {
              src: ghostImageUrl,
              alt: '',
              class: 'note-card-photo',
            }),
          ]),
        );
      }

      const ghostChildren: Node[] = [
        el(
          'div',
          {
            class: 'placement-ghost-paper',
            'data-note-paper': getNotePaperColor(this.getSessionStyle()),
          },
          ghostPaperChildren,
        ),
        el('span', { class: 'placement-ghost-pin', 'aria-hidden': 'true' }),
      ];
      if (this.session.mode === 'move-stack') {
        ghostChildren.push(
          el('span', { class: 'stack-count-badge', 'aria-hidden': 'true' }, [
            String(this.session.stack.count),
          ]),
        );
      }

      this.ghostEl = el(
        'div',
        {
          class: 'placement-ghost',
          'aria-hidden': 'true',
        },
        ghostChildren,
      );
      this.boardElement.appendChild(this.ghostEl);
      this.updatePlacementVisuals();
    }
  }

  private startPendingLift(
    note: NoteDTO,
    stack: StackDTO,
    startX: number,
    startY: number,
  ): void {
    this.clearPendingLift();
    this.pendingLift = { note, stack, startX, startY };
    window.addEventListener('pointermove', this.boundLiftPointerMove);
    window.addEventListener('pointerup', this.boundLiftPointerUp);
    window.addEventListener('pointercancel', this.boundLiftPointerUp);
  }

  private handleLiftPointerMove(e: PointerEvent): void {
    if (!this.pendingLift) return;
    const dx = e.clientX - this.pendingLift.startX;
    const dy = e.clientY - this.pendingLift.startY;
    if (dx * dx + dy * dy < DRAG_LIFT_THRESHOLD_PX * DRAG_LIFT_THRESHOLD_PX) {
      return;
    }
    const { note, stack } = this.pendingLift;
    this.clearPendingLift();
    this.suppressNextStackClick = true;
    window.setTimeout(() => {
      this.suppressNextStackClick = false;
    }, 80);
    if (stack.count > 1) {
      this.startMoveStack(stack, { clientX: e.clientX, clientY: e.clientY });
    } else {
      this.startMoveNote(note, stack, { clientX: e.clientX, clientY: e.clientY });
    }
  }

  private clearPendingLift(): void {
    this.pendingLift = null;
    window.removeEventListener('pointermove', this.boundLiftPointerMove);
    window.removeEventListener('pointerup', this.boundLiftPointerUp);
    window.removeEventListener('pointercancel', this.boundLiftPointerUp);
  }

  private startPointerDrag(clientX: number, clientY: number): void {
    if (!this.session) return;
    this.isPointerDragging = true;
    window.addEventListener('pointermove', this.boundWindowPointerMove);
    window.addEventListener('pointerup', this.boundWindowPointerUp);
    window.addEventListener('pointercancel', this.boundWindowPointerCancel);

    if (this.isCompactViewport()) {
      const msg = this.getSessionMessage();
      const snippet = msg.length > 42 ? `${msg.slice(0, 42)}…` : msg;
      this.compactFloatEl = el(
        'div',
        {
          class: 'compact-drag-float',
          'data-note-paper': getNotePaperColor(this.getSessionStyle()),
          'aria-hidden': 'true',
        },
        [snippet],
      );
      document.body.appendChild(this.compactFloatEl);
      this.updateCompactDragAt(clientX, clientY);
    } else {
      this.updateCursorFromClientPoint(clientX, clientY);
    }
  }

  private handlePointerMove(e: PointerEvent): void {
    if (!this.isPointerDragging || !this.session || this.isSubmitting) return;
    if (this.isCompactViewport()) {
      this.updateCompactDragAt(e.clientX, e.clientY);
    } else {
      this.updateCursorFromClientPoint(e.clientX, e.clientY);
    }
  }

  private handlePointerUp(e: PointerEvent): void {
    if (!this.isPointerDragging) return;
    const compact = this.isCompactViewport();
    if (compact) {
      this.updateCompactDragAt(e.clientX, e.clientY);
    } else {
      this.updateCursorFromClientPoint(e.clientX, e.clientY);
    }
    this.stopPointerDrag();
    this.suppressNextBoardClick = true;
    window.setTimeout(() => {
      this.suppressNextBoardClick = false;
    }, 50);

    if (!this.session || this.isSubmitting) return;

    if (compact) {
      this.commitCompactDragTarget();
    } else {
      void this.tryCommitCurrentEvaluation();
    }
  }

  private cancelActiveDrag(): void {
    this.stopPointerDrag();
  }

  private stopPointerDrag(): void {
    this.isPointerDragging = false;
    window.removeEventListener('pointermove', this.boundWindowPointerMove);
    window.removeEventListener('pointerup', this.boundWindowPointerUp);
    window.removeEventListener('pointercancel', this.boundWindowPointerCancel);
    if (this.compactFloatEl) {
      this.compactFloatEl.remove();
      this.compactFloatEl = null;
    }
    for (const slot of this.boardElement.querySelectorAll<HTMLElement>('.cork-vacant-slot')) {
      delete slot.dataset.dragHover;
    }
  }

  private updateCompactDragAt(clientX: number, clientY: number): void {
    if (this.compactFloatEl) {
      this.compactFloatEl.style.left = `${clientX}px`;
      this.compactFloatEl.style.top = `${clientY}px`;
    }

    for (const node of this.stackNodes.values()) {
      delete node.dataset.dropState;
    }
    for (const slot of this.boardElement.querySelectorAll<HTMLElement>('.cork-vacant-slot')) {
      delete slot.dataset.dragHover;
    }

    const hit = document.elementFromPoint(clientX, clientY);
    const mergeEl = hit?.closest<HTMLElement>('[data-merge-stack-id]');
    if (mergeEl) {
      const stackId = mergeEl.dataset.mergeStackId ?? '';
      const zone = mergeEl.dataset.mergeZone === 'edge' ? 'edge' : 'pin';
      this.compactDragTarget = { kind: 'merge-stack', stackId, targetZone: zone };
      const stackNode = this.stackNodes.get(stackId);
      if (stackNode) {
        stackNode.dataset.dropState = zone === 'pin' ? 'merge-pin' : 'merge-edge';
      }
      if (this.compactFloatEl) this.compactFloatEl.dataset.validity = 'valid';
      this.bannerElement.dataset.status = 'on-track';
      if (this.statusTextEl) {
        this.statusTextEl.textContent =
          zone === 'pin'
            ? 'Alfinete em foco — solte para empilhar.'
            : 'Borda exposta em foco — solte para empilhar.';
      }
      return;
    }

    const slotEl = hit?.closest<HTMLElement>('[data-vacant-x]');
    if (slotEl) {
      const x = Number(slotEl.dataset.vacantX);
      const y = Number(slotEl.dataset.vacantY);
      if (Number.isInteger(x) && Number.isInteger(y)) {
        this.compactDragTarget = { kind: 'new-stack', x, y, slotEl };
        slotEl.dataset.dragHover = 'true';
        if (this.compactFloatEl) this.compactFloatEl.dataset.validity = 'valid';
        this.bannerElement.dataset.status = 'on-track';
        if (this.statusTextEl) {
          this.statusTextEl.textContent =
            this.session?.mode === 'move'
              ? 'Espaço livre na cortiça — solte para mover o recado.'
              : 'Espaço livre na cortiça — solte para criar nova pilha.';
        }
        return;
      }
    }

    const selfEl = hit?.closest<HTMLElement>('[data-invalid-self]');
    if (selfEl) {
      const stackId = selfEl.dataset.invalidSelf ?? '';
      this.compactDragTarget = { kind: 'invalid-self', stackId };
      if (this.compactFloatEl) this.compactFloatEl.dataset.validity = 'invalid';
      this.bannerElement.dataset.status = 'critical';
      if (this.statusTextEl) {
        this.statusTextEl.textContent =
          'Este recado já está nesta pilha — escolha um espaço livre ou outra pilha.';
      }
      return;
    }

    const bodyEl = hit?.closest<HTMLElement>('[data-invalid-body]');
    if (bodyEl) {
      const stackId = bodyEl.dataset.invalidBody ?? '';
      this.compactDragTarget = { kind: 'invalid-body', stackId };
      const stackNode = this.stackNodes.get(stackId);
      if (stackNode) stackNode.dataset.dropState = 'invalid-body';
      if (this.compactFloatEl) this.compactFloatEl.dataset.validity = 'invalid';
      this.bannerElement.dataset.status = 'critical';
      if (this.statusTextEl) {
        this.statusTextEl.textContent =
          'Posição inválida sobre o corpo do papel — escolha um espaço livre ou aponte no alfinete/borda.';
      }
      return;
    }

    this.compactDragTarget = { kind: 'invalid-outside' };
    if (this.compactFloatEl) this.compactFloatEl.dataset.validity = 'invalid';
    this.bannerElement.dataset.status = 'critical';
    if (this.statusTextEl) {
      this.statusTextEl.textContent =
        'Fora de um alvo válido — solte em um espaço livre na cortiça ou no alfinete/borda.';
    }
  }

  private commitCompactDragTarget(): void {
    const target = this.compactDragTarget;
    if (target.kind === 'new-stack') {
      void this.commitActivePlacement({ kind: 'new-stack', x: target.x, y: target.y });
      return;
    }
    if (target.kind === 'merge-stack') {
      void this.commitActivePlacement({
        kind: 'merge-stack',
        stackId: target.stackId,
        targetZone: target.targetZone,
      });
      return;
    }
    if (target.kind === 'invalid-self') {
      this.reportCompactInvalidSelf(target.stackId);
      return;
    }
    if (target.kind === 'invalid-body') {
      this.reportCompactInvalidBody(target.stackId);
      return;
    }
    this.bannerElement.dataset.status = 'critical';
    if (this.statusTextEl) {
      this.statusTextEl.textContent =
        'Soltura fora do mural — posição mantida. Escolha um espaço livre ou alfinete/borda.';
    }
  }

  private reportCompactInvalidBody(stackId: string): void {
    for (const node of this.stackNodes.values()) {
      delete node.dataset.dropState;
    }
    const node = this.stackNodes.get(stackId);
    if (node) {
      node.dataset.dropState = 'invalid-body';
    }
    this.bannerElement.dataset.status = 'critical';
    if (this.statusTextEl) {
      this.statusTextEl.textContent =
        'Não é possível colocar sobre o corpo do papel — rascunho mantido. Escolha um espaço livre ou toque no alfinete/borda.';
    }
  }

  private reportCompactInvalidSelf(stackId: string): void {
    for (const node of this.stackNodes.values()) {
      delete node.dataset.dropState;
    }
    const node = this.stackNodes.get(stackId);
    if (node) {
      node.dataset.dropState = 'invalid-body';
    }
    this.bannerElement.dataset.status = 'critical';
    if (this.statusTextEl) {
      this.statusTextEl.textContent =
        'Este recado já está nesta pilha — escolha um espaço livre ou outra pilha, ou pressione Esc para cancelar.';
    }
  }

  private updateCursorFromClientPoint(clientX: number, clientY: number): void {
    const rect = this.boardElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    if (!prefersReducedMotion()) {
      if (this.lastGhostClientX !== null) {
        const dx = clientX - this.lastGhostClientX;
        const targetTilt = Math.max(-8.5, Math.min(8.5, dx * 0.42 - 1.2));
        this.ghostTiltDeg = this.ghostTiltDeg * 0.62 + targetTilt * 0.38;
      }
      this.lastGhostClientX = clientX;
    } else {
      this.ghostTiltDeg = -1.4;
    }

    this.cursorX = ((clientX - rect.left) / rect.width) * BOARD_W;
    this.cursorY = ((clientY - rect.top) / rect.height) * BOARD_H;
    this.currentEval = evaluateBoardPlacement(
      this.cursorX,
      this.cursorY,
      this.stacks,
      this.getEvaluationOptions(),
    );
    this.updatePlacementVisuals();
  }

  private handlePlacementKeyDown(e: KeyboardEvent): void {
    if (!this.session || this.isSubmitting) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      this.cancelCurrentSession();
      return;
    }

    if (this.isCompactViewport()) {
      if (
        e.key === 'ArrowRight' ||
        e.key === 'ArrowDown' ||
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowUp'
      ) {
        const focusables = Array.from(
          this.boardElement.querySelectorAll<HTMLElement>(
            '.cork-vacant-slot, .stack-pin-target, .stack-edge-target',
          ),
        );
        if (focusables.length === 0) return;
        e.preventDefault();
        const currentIdx = focusables.indexOf(document.activeElement as HTMLElement);
        const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
        const nextIdx =
          currentIdx === -1
            ? 0
            : (currentIdx + delta + focusables.length) % focusables.length;
        focusables[nextIdx]?.focus();
      }
      return;
    }

    if (e.key === ']' || e.key === 'PageDown') {
      e.preventDefault();
      this.cycleTarget(1);
      return;
    }

    if (e.key === '[' || e.key === 'PageUp') {
      e.preventDefault();
      this.cycleTarget(-1);
      return;
    }

    const step = e.shiftKey ? 8 : 24;
    let moved = false;

    if (e.key === 'ArrowLeft') {
      this.cursorX = Math.max(0, this.cursorX - step);
      moved = true;
    } else if (e.key === 'ArrowRight') {
      this.cursorX = Math.min(BOARD_W, this.cursorX + step);
      moved = true;
    } else if (e.key === 'ArrowUp') {
      this.cursorY = Math.max(0, this.cursorY - step);
      moved = true;
    } else if (e.key === 'ArrowDown') {
      this.cursorY = Math.min(BOARD_H, this.cursorY + step);
      moved = true;
    }

    if (moved) {
      e.preventDefault();
      this.currentEval = evaluateBoardPlacement(
        this.cursorX,
        this.cursorY,
        this.stacks,
        this.getEvaluationOptions(),
      );
      this.updatePlacementVisuals();
      return;
    }

    if (
      (e.key === 'Enter' || e.key === ' ') &&
      document.activeElement === this.boardElement
    ) {
      e.preventDefault();
      void this.tryCommitCurrentEvaluation();
    }
  }

  private cycleTarget(delta: number): void {
    const targets = this.buildCycleTargets();
    if (targets.length === 0) return;
    this.cycleIndex = (this.cycleIndex + delta + targets.length) % targets.length;
    const target = targets[this.cycleIndex];
    if (!target) return;
    this.cursorX = target.x;
    this.cursorY = target.y;
    this.currentEval = evaluateBoardPlacement(
      this.cursorX,
      this.cursorY,
      this.stacks,
      this.getEvaluationOptions(),
    );
    this.updatePlacementVisuals();
    this.boardElement.focus({ preventScroll: true });
  }

  private updatePlacementVisuals(): void {
    for (const node of this.stackNodes.values()) {
      delete node.dataset.dropState;
    }

    if (this.isCompactViewport()) {
      return;
    }

    const ev = this.currentEval;
    const isMoveStack = this.session?.mode === 'move-stack';
    const isMove = this.session?.mode === 'move' || isMoveStack;

    if (this.ghostEl) {
      const clampedX = Math.max(0, Math.min(BOARD_W, this.cursorX));
      const clampedY = Math.max(0, Math.min(BOARD_H, this.cursorY));
      const pctX = (clampedX / BOARD_W) * 100;
      const pctY = (clampedY / BOARD_H) * 100;
      this.ghostEl.style.setProperty('--ghost-x', String(pctX));
      this.ghostEl.style.setProperty('--ghost-y', String(pctY));
      this.ghostEl.style.setProperty('--ghost-tilt', `${this.ghostTiltDeg.toFixed(2)}deg`);
      this.boardElement.style.setProperty('--cursor-pct-x', `${pctX.toFixed(1)}%`);
      this.boardElement.style.setProperty('--cursor-pct-y', `${pctY.toFixed(1)}%`);

      if (ev.kind === 'new-stack') {
        this.ghostEl.dataset.validity = 'valid-new';
      } else if (ev.kind === 'merge-stack') {
        this.ghostEl.dataset.validity = 'valid-merge';
      } else {
        this.ghostEl.dataset.validity = 'invalid';
      }
    }

    if (ev.kind === 'merge-stack') {
      const targetNode = this.stackNodes.get(ev.stackId);
      if (targetNode) {
        targetNode.dataset.dropState =
          ev.targetZone === 'pin' ? 'merge-pin' : 'merge-edge';
      }
      this.bannerElement.dataset.status = 'on-track';
      if (this.statusTextEl) {
        this.statusTextEl.textContent =
          ev.targetZone === 'pin'
            ? 'Empilhar nesta pilha — clique, solte ou pressione Enter.'
            : 'Empilhar sobre este post-it — clique, solte ou pressione Enter.';
      }
    } else if (ev.kind === 'new-stack') {
      this.bannerElement.dataset.status = 'on-track';
      if (this.statusTextEl) {
        this.statusTextEl.textContent = isMoveStack
          ? 'Espaço livre válido — solte ou pressione Enter para mover a pilha inteira.'
          : isMove
            ? 'Espaço livre válido — solte ou pressione Enter para mover o recado.'
            : 'Espaço livre válido — solte ou pressione Enter para criar nova pilha.';
      }
    } else if (ev.kind === 'invalid-self') {
      const selfNode = this.stackNodes.get(ev.stackId);
      if (selfNode) {
        selfNode.dataset.dropState = 'invalid-body';
      }
      this.bannerElement.dataset.status = 'critical';
      if (this.statusTextEl) {
        this.statusTextEl.textContent =
          'O recado já está nesta posição/pilha — escolha outro espaço livre ou pilha, ou Esc para cancelar.';
      }
    } else if (ev.kind === 'invalid-overlap') {
      const conflictNode = this.stackNodes.get(ev.conflictingStackId);
      if (conflictNode) {
        conflictNode.dataset.dropState = 'invalid-body';
      }
      this.bannerElement.dataset.status = 'critical';
      if (this.statusTextEl) {
        this.statusTextEl.textContent =
          'Muito próximo de outro post-it — afaste um pouco para criar pilha nova ou passe por cima dele para empilhar.';
      }
    } else {
      this.bannerElement.dataset.status = 'critical';
      if (this.statusTextEl) {
        this.statusTextEl.textContent =
          'Fora da área útil da cortiça — mantenha o papel dentro da moldura.';
      }
    }
  }

  private async tryCommitCurrentEvaluation(): Promise<void> {
    if (this.currentEval.kind === 'new-stack') {
      await this.commitActivePlacement({
        kind: 'new-stack',
        x: this.currentEval.x,
        y: this.currentEval.y,
      });
      return;
    }

    if (this.currentEval.kind === 'merge-stack') {
      await this.commitActivePlacement({
        kind: 'merge-stack',
        stackId: this.currentEval.stackId,
        targetZone: this.currentEval.targetZone,
      });
      return;
    }

    this.updatePlacementVisuals();
  }

  private async commitActivePlacement(placement: NotePlacement): Promise<void> {
    if (this.isSubmitting || !this.session) return;
    this.isSubmitting = true;
    if (this.statusTextEl) {
      this.statusTextEl.textContent =
        this.session.mode === 'move-stack'
          ? 'Reposicionando pilha no mural...'
          : this.session.mode === 'move'
            ? 'Reposicionando recado no mural...'
            : 'Fixando recado no mural...';
    }
    if (this.session.mode === 'move-stack') {
      if (this.options.onCommitMoveStack) {
        await this.options.onCommitMoveStack(this.session.stack, placement);
      } else {
        await this.options.onCommitMove(this.session.frontNote, placement);
      }
    } else if (this.session.mode === 'move') {
      await this.options.onCommitMove(this.session.note, placement);
    } else {
      await this.options.onCommitPlacement(placement);
    }
  }
}
