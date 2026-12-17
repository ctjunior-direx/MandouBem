import type { PinColor } from './types';

/**
 * Geometria canônica do mural de cortiça compartilhada entre frontend e backend.
 * Todas as coordenadas usam espaço lógico 1000 x 625 (proporção 16:10).
 */
export const BOARD_W = 1000;
export const BOARD_H = 625;

export const BOARD_MARGIN_X = 28;
export const BOARD_MARGIN_Y = 28;

export const NOTE_W = 136;
export const NOTE_H = 136;

/** Folga mínima entre bordas de duas pilhas distintas para evitar sobreposição visual/rotacional */
export const STACK_CLEARANCE = 14;

export const MIN_STACK_X = BOARD_MARGIN_X + NOTE_W / 2; // 96
export const MAX_STACK_X = BOARD_W - BOARD_MARGIN_X - NOTE_W / 2; // 904
export const MIN_STACK_Y = BOARD_MARGIN_Y + NOTE_H / 2; // 96
export const MAX_STACK_Y = BOARD_H - BOARD_MARGIN_Y - NOTE_H / 2; // 529

/** Raio lógico do alvo do alfinete (garante >= 44px no desktop/tablet e toque amplo) */
export const PIN_CENTER_OFFSET_Y = -NOTE_H / 2 + 12; // -56 relativo ao centro do papel
export const PIN_HIT_RADIUS = 28;

/** Largura da aba/borda exposta válida para empilhamento (topo e lateral direita da pilha) */
export const EDGE_TAB_BAND = 18;
export const EDGE_TAB_OUTER_REACH = 14;

export const MAX_VISIBLE_LAYERS = 3;

export const PIN_PALETTE: readonly PinColor[] = [
  'crimson',
  'cobalt',
  'emerald',
  'tangerine',
  'violet',
  'teal',
  'amber',
] as const;

export interface StackGeometry {
  id: string;
  x: number;
  y: number;
}

export type PlacementEvaluation =
  | { kind: 'new-stack'; x: number; y: number }
  | { kind: 'merge-stack'; stackId: string; targetZone: 'pin' | 'edge' }
  | { kind: 'invalid-overlap'; conflictingStackId: string }
  | { kind: 'invalid-self'; stackId: string }
  | { kind: 'invalid-outside' };

export interface PlacementEvaluationOptions {
  /** Pilha proibida para empilhamento (evita auto-empilhar um recado na própria pilha) */
  disallowMergeStackId?: string;
  /** Pilha ignorada para colisão (quando movendo uma pilha de 1 único recado para outro ponto) */
  ignoreCollisionStackId?: string;
  /** Posição original exata considerada no-op ao mover pilha de 1 recado */
  noopOrigin?: { x: number; y: number };
}

/**
 * Verifica se um ponto está dentro dos limites gerais da cortiça.
 */
export function isPointInsideBoard(px: number, py: number): boolean {
  return (
    Number.isFinite(px) &&
    Number.isFinite(py) &&
    px >= 0 &&
    px <= BOARD_W &&
    py >= 0 &&
    py <= BOARD_H
  );
}

/**
 * Verifica se o centro (x, y) mantém o papel inteiro dentro das margens úteis da cortiça.
 */
export function isValidNewStackBounds(x: number, y: number): boolean {
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    x >= MIN_STACK_X &&
    x <= MAX_STACK_X &&
    y >= MIN_STACK_Y &&
    y <= MAX_STACK_Y
  );
}

/**
 * Verifica colisão entre duas posições de pilha (incluindo folga de rotação/camadas).
 */
export function doStacksCollide(
  a: { x: number; y: number },
  b: { x: number; y: number },
): boolean {
  const minDx = NOTE_W + STACK_CLEARANCE;
  const minDy = NOTE_H + STACK_CLEARANCE;
  return Math.abs(a.x - b.x) < minDx && Math.abs(a.y - b.y) < minDy;
}

/**
 * Retorna a primeira pilha que colide com um novo recado centrado em (x, y), ou null.
 */
export function findCollidingStack(
  x: number,
  y: number,
  stacks: readonly StackGeometry[],
): StackGeometry | null {
  for (const stack of stacks) {
    if (doStacksCollide({ x, y }, stack)) {
      return stack;
    }
  }
  return null;
}

/**
 * Verifica se o ponto (px, py) atinge a zona do alfinete de uma pilha.
 */
export function isPointInPinZone(px: number, py: number, stack: StackGeometry): boolean {
  const pinX = stack.x;
  const pinY = stack.y + PIN_CENTER_OFFSET_Y;
  const dx = px - pinX;
  const dy = py - pinY;
  return dx * dx + dy * dy <= PIN_HIT_RADIUS * PIN_HIT_RADIUS;
}

/**
 * Verifica se o ponto (px, py) atinge a borda/aba exposta da pilha (topo ou lateral direita),
 * SEM aceitar o corpo central do papel.
 */
export function isPointInExposedEdgeZone(
  px: number,
  py: number,
  stack: StackGeometry,
): boolean {
  const left = stack.x - NOTE_W / 2;
  const right = stack.x + NOTE_W / 2;
  const top = stack.y - NOTE_H / 2;
  const bottom = stack.y + NOTE_H / 2;

  // Borda superior (exceto corpo inferior)
  const inTopEdge =
    px >= left - EDGE_TAB_OUTER_REACH &&
    px <= right + EDGE_TAB_OUTER_REACH &&
    py >= top - EDGE_TAB_OUTER_REACH &&
    py <= top + EDGE_TAB_BAND;

  // Aba/borda lateral direita exposta (onde camadas/contagem aparecem)
  const inRightEdge =
    px >= right - EDGE_TAB_BAND &&
    px <= right + EDGE_TAB_OUTER_REACH &&
    py >= top - EDGE_TAB_OUTER_REACH &&
    py <= bottom + EDGE_TAB_OUTER_REACH / 2;

  return inTopEdge || inRightEdge;
}

/**
 * Verifica se o ponto está sobre o corpo do papel de uma pilha existente.
 */
export function isPointInPaperBody(px: number, py: number, stack: StackGeometry): boolean {
  const left = stack.x - NOTE_W / 2;
  const right = stack.x + NOTE_W / 2;
  const top = stack.y - NOTE_H / 2;
  const bottom = stack.y + NOTE_H / 2;

  const insideRect = px >= left && px <= right && py >= top && py <= bottom;
  if (!insideRect) {
    return false;
  }
  return !isPointInPinZone(px, py, stack) && !isPointInExposedEdgeZone(px, py, stack);
}

/**
 * Avalia um ponto de posicionamento (px, py) no mural lógico contra as pilhas existentes:
 * 1. Fora da cortiça -> invalid-outside
 * 2. Alvo de alfinete de pilha existente -> merge-stack ('pin')
 * 3. Corpo ou borda exposta de pilha existente -> merge-stack ('edge')
 * 4. Fora das margens úteis de novo papel -> invalid-outside
 * 5. Colisão de margem com pilha existente -> invalid-overlap
 * 6. Espaço livre válido -> new-stack
 */
export function evaluateBoardPlacement(
  px: number,
  py: number,
  stacks: readonly StackGeometry[],
  options: PlacementEvaluationOptions = {},
): PlacementEvaluation {
  if (!isPointInsideBoard(px, py)) {
    return { kind: 'invalid-outside' };
  }

  const mergeCandidates = stacks.filter(
    (s) => s.id !== options.ignoreCollisionStackId,
  );

  // Prioridade 1: alvo direto no alfinete (verifica da mais recente/topo para a base)
  for (let i = mergeCandidates.length - 1; i >= 0; i -= 1) {
    const stack = mergeCandidates[i];
    if (stack && isPointInPinZone(px, py, stack)) {
      if (stack.id === options.disallowMergeStackId) {
        return { kind: 'invalid-self', stackId: stack.id };
      }
      return { kind: 'merge-stack', stackId: stack.id, targetZone: 'pin' };
    }
  }

  // Prioridade 2: qualquer área do post-it existente (borda exposta ou corpo) empilha diretamente
  for (let i = mergeCandidates.length - 1; i >= 0; i -= 1) {
    const stack = mergeCandidates[i];
    if (
      stack &&
      (isPointInExposedEdgeZone(px, py, stack) || isPointInPaperBody(px, py, stack))
    ) {
      if (stack.id === options.disallowMergeStackId) {
        return { kind: 'invalid-self', stackId: stack.id };
      }
      return { kind: 'merge-stack', stackId: stack.id, targetZone: 'edge' };
    }
  }

  // Prioridade 4: novo papel precisa caber inteiro nas margens da cortiça
  const roundedX = Math.round(px);
  const roundedY = Math.round(py);
  if (!isValidNewStackBounds(roundedX, roundedY)) {
    return { kind: 'invalid-outside' };
  }

  // Prioridade 4b: rejeita no-op exato ao mover pilha única para a mesmíssima posição
  if (
    options.noopOrigin &&
    options.ignoreCollisionStackId &&
    Math.abs(roundedX - options.noopOrigin.x) < 12 &&
    Math.abs(roundedY - options.noopOrigin.y) < 12
  ) {
    return { kind: 'invalid-self', stackId: options.ignoreCollisionStackId };
  }

  // Prioridade 5: novo papel não pode colidir com nenhuma pilha ativa (exceto a própria pilha única em movimento)
  const collisionStacks = options.ignoreCollisionStackId
    ? stacks.filter((s) => s.id !== options.ignoreCollisionStackId)
    : stacks;
  const colliding = findCollidingStack(roundedX, roundedY, collisionStacks);
  if (colliding) {
    return { kind: 'invalid-overlap', conflictingStackId: colliding.id };
  }

  return { kind: 'new-stack', x: roundedX, y: roundedY };
}

/**
 * Validação estrita no servidor para criação de uma nova pilha em (x, y).
 */
export function validateNewStackPosition(
  x: number,
  y: number,
  existingStacks: readonly StackGeometry[],
): { ok: true; x: number; y: number } | { ok: false; reason: 'OUT_OF_BOUNDS' | 'COLLISION' } {
  if (!Number.isInteger(x) || !Number.isInteger(y) || !isValidNewStackBounds(x, y)) {
    return { ok: false, reason: 'OUT_OF_BOUNDS' };
  }
  if (findCollidingStack(x, y, existingStacks) !== null) {
    return { ok: false, reason: 'COLLISION' };
  }
  return { ok: true, x, y };
}

/**
 * Encontra posições livres determinísticas no mural (para teclado e mobile).
 */
export function findVacantSpots(
  stacks: readonly StackGeometry[],
  maxResults = 12,
): Array<{ x: number; y: number }> {
  const spots: Array<{ x: number; y: number }> = [];
  const stepX = 64;
  const stepY = 64;

  // Grade principal bem distribuída primeiro (6 x 3)
  const preferredCols = [108, 265, 422, 578, 735, 892];
  const preferredRows = [110, 312, 514];
  for (const y of preferredRows) {
    for (const x of preferredCols) {
      if (isValidNewStackBounds(x, y) && !findCollidingStack(x, y, stacks)) {
        spots.push({ x, y });
        if (spots.length >= maxResults) {
          return spots;
        }
      }
    }
  }

  // Busca fina complementar caso os slots preferenciais estejam parcialmente ocupados
  for (let y = MIN_STACK_Y; y <= MAX_STACK_Y; y += stepY) {
    for (let x = MIN_STACK_X; x <= MAX_STACK_X; x += stepX) {
      if (findCollidingStack(x, y, stacks)) {
        continue;
      }
      const alreadyNear = spots.some(
        (s) => Math.abs(s.x - x) < 48 && Math.abs(s.y - y) < 48,
      );
      if (!alreadyNear) {
        spots.push({ x, y });
        if (spots.length >= maxResults) {
          return spots;
        }
      }
    }
  }

  return spots;
}

/**
 * Descreve a região canônica do mural para acessibilidade de alvos livres (teclado/mobile).
 */
export function describeBoardRegion(x: number, y: number): string {
  const col =
    x < BOARD_W / 3
      ? 'à esquerda'
      : x > (BOARD_W * 2) / 3
        ? 'à direita'
        : 'no centro';
  const row =
    y < BOARD_H / 3
      ? 'Parte superior'
      : y > (BOARD_H * 2) / 3
        ? 'Parte inferior'
        : 'Meio';
  return `${row} ${col}`;
}

/**
 * Quantidade de camadas de papel desenhadas (1 a 3) preservando a contagem real separadamente.
 */
export function getVisibleLayerCount(realCount: number): number {
  if (realCount <= 1) return 1;
  if (realCount === 2) return 2;
  return MAX_VISIBLE_LAYERS;
}

/**
 * Cor decorativa determinística para alfinete com base em um seed estável.
 */
export function pickPinColor(seed: string): PinColor {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const index = Math.abs(hash) % PIN_PALETTE.length;
  return PIN_PALETTE[index] ?? 'crimson';
}

/**
 * Rotação leve e natural determinística em graus (-2.2..+2.2) para o papel amarelo.
 */
export function pickNoteRotation(seed: string): number {
  let hash = 5381;
  for (let i = 0; i < seed.length; i += 1) {
    hash = ((hash << 5) + hash + seed.charCodeAt(i)) | 0;
  }
  const normalized = (Math.abs(hash) % 45) / 10 - 2.2;
  // Evita exatamente 0.0 para manter naturalidade orgânica (1–2 graus típicos)
  const value = Math.abs(normalized) < 0.6 ? (normalized < 0 ? -1.1 : 1.1) : normalized;
  return Math.round(value * 10) / 10;
}
