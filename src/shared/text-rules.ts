import type {
  NoteFontSize,
  NoteInkColor,
  NotePaperColor,
  NoteStyle,
  NoteTextAlign,
  TextRun,
  TextRunStyle,
} from './types';

/**
 * Regras compartilhadas de validação, contagem de texto e estilização controlada
 * (frontend e backend). Conta caracteres percebidos pelo usuário (grapheme clusters).
 */

export const MAX_MESSAGE_CHARS = 150;

export const NOTE_INK_COLORS: readonly NoteInkColor[] = [
  'ink',
  'teal',
  'orange',
  'crimson',
  'cobalt',
  'violet',
  'emerald',
] as const;

export const NOTE_FONT_SIZES: readonly NoteFontSize[] = ['sm', 'md', 'lg'] as const;

export const NOTE_TEXT_ALIGNS: readonly NoteTextAlign[] = ['left', 'center'] as const;

export const NOTE_PAPER_COLORS: readonly NotePaperColor[] = [
  'yellow',
  'pink',
  'blue',
  'green',
  'orange',
] as const;

export const DEFAULT_NOTE_PAPER: NotePaperColor = 'yellow';

export const DEFAULT_NOTE_STYLE: Readonly<NoteStyle> = Object.freeze({
  bold: false,
  italic: false,
  underline: false,
  color: 'ink',
  size: 'md',
  align: 'left',
  paper: DEFAULT_NOTE_PAPER,
});

const INK_COLOR_SET = new Set<string>(NOTE_INK_COLORS);
const FONT_SIZE_SET = new Set<string>(NOTE_FONT_SIZES);
const TEXT_ALIGN_SET = new Set<string>(NOTE_TEXT_ALIGNS);
const PAPER_COLOR_SET = new Set<string>(NOTE_PAPER_COLORS);

export function getNotePaperColor(style?: NoteStyle | null): NotePaperColor {
  const raw = style?.paper;
  return typeof raw === 'string' && PAPER_COLOR_SET.has(raw)
    ? (raw as NotePaperColor)
    : DEFAULT_NOTE_PAPER;
}

function sanitizeRunStyle(raw: Record<string, unknown>): TextRunStyle {
  const out: TextRunStyle = {};
  if (raw.bold === true) out.bold = true;
  if (raw.italic === true) out.italic = true;
  if (raw.underline === true) out.underline = true;
  if (typeof raw.color === 'string' && INK_COLOR_SET.has(raw.color) && raw.color !== 'ink') {
    out.color = raw.color as NoteInkColor;
  }
  if (typeof raw.size === 'string' && FONT_SIZE_SET.has(raw.size) && raw.size !== 'md') {
    out.size = raw.size as NoteFontSize;
  }
  return out;
}

function sameRunStyle(a: TextRunStyle, b: TextRunStyle): boolean {
  return (
    Boolean(a.bold) === Boolean(b.bold) &&
    Boolean(a.italic) === Boolean(b.italic) &&
    Boolean(a.underline) === Boolean(b.underline) &&
    (a.color ?? 'ink') === (b.color ?? 'ink') &&
    (a.size ?? 'md') === (b.size ?? 'md')
  );
}

/**
 * Compacta runs adjacentes com estilo idêntico e descarta trechos vazios.
 */
export function compactTextRuns(runs: readonly TextRun[]): TextRun[] {
  const out: TextRun[] = [];
  for (const run of runs) {
    if (!run.text) continue;
    const cleanStyle = sanitizeRunStyle(run as unknown as Record<string, unknown>);
    const prev = out[out.length - 1];
    if (prev && sameRunStyle(prev, cleanStyle)) {
      prev.text += run.text;
    } else {
      out.push({ text: run.text, ...cleanStyle });
    }
  }
  return out;
}

/**
 * Aplica um ajuste parcial de estilo apenas aos caracteres no intervalo [start, end).
 */
export function applyStyleToRunRange(
  runs: readonly TextRun[],
  start: number,
  end: number,
  patch: Partial<TextRunStyle>,
): TextRun[] {
  const s = Math.max(0, Math.min(start, end));
  const e = Math.max(start, end);
  if (s === e) {
    return compactTextRuns(runs);
  }

  const next: TextRun[] = [];
  let cursor = 0;

  for (const run of runs) {
    const runStart = cursor;
    const runEnd = cursor + run.text.length;
    cursor = runEnd;

    if (runEnd <= s || runStart >= e) {
      next.push({ ...run });
      continue;
    }

    const baseStyle = sanitizeRunStyle(run as unknown as Record<string, unknown>);
    const patchedStyle = sanitizeRunStyle({
      ...baseStyle,
      ...patch,
    } as Record<string, unknown>);

    if (runStart < s) {
      next.push({ text: run.text.slice(0, s - runStart), ...baseStyle });
    }

    const midStart = Math.max(s - runStart, 0);
    const midEnd = Math.min(e - runStart, run.text.length);
    if (midEnd > midStart) {
      next.push({ text: run.text.slice(midStart, midEnd), ...patchedStyle });
    }

    if (runEnd > e) {
      next.push({ text: run.text.slice(e - runStart), ...baseStyle });
    }
  }

  return compactTextRuns(next);
}

/**
 * Recorta espaços/quebras das extremidades e colapsa quebras excessivas (> 3),
 * mantendo o alinhamento exato dos runs com `validateMessage(message).normalized`.
 */
export function normalizeRunsToMessage(
  runs: readonly TextRun[],
  expectedNormalizedMessage: string,
): TextRun[] | undefined {
  if (runs.length === 0) return undefined;

  // Expande para caracteres com estilo para acompanhar exatamente o trim + colapso de \n{4,}
  const chars: Array<{ ch: string; style: TextRunStyle }> = [];
  for (const run of runs) {
    const normalizedText = normalizeLineEndings(run.text);
    if (hasDisallowedControlChars(normalizedText)) {
      return undefined;
    }
    const style = sanitizeRunStyle(run as unknown as Record<string, unknown>);
    for (let i = 0; i < normalizedText.length; i += 1) {
      chars.push({ ch: normalizedText[i] ?? '', style });
    }
  }

  // Colapsa 4+ quebras consecutivas em no máximo 3 (igual a validateMessage)
  const collapsed: Array<{ ch: string; style: TextRunStyle }> = [];
  let consecutiveNewlines = 0;
  for (const item of chars) {
    if (item.ch === '\n') {
      consecutiveNewlines += 1;
      if (consecutiveNewlines <= 3) {
        collapsed.push(item);
      }
    } else {
      consecutiveNewlines = 0;
      collapsed.push(item);
    }
  }

  // Trim das extremidades (mesma regra de String.prototype.trim())
  let left = 0;
  while (left < collapsed.length && /^\s$/.test(collapsed[left]?.ch ?? '')) {
    left += 1;
  }
  let right = collapsed.length;
  while (right > left && /^\s$/.test(collapsed[right - 1]?.ch ?? '')) {
    right -= 1;
  }

  const sliced = collapsed.slice(left, right);
  const rebuiltText = sliced.map((c) => c.ch).join('');
  if (rebuiltText !== expectedNormalizedMessage) {
    return undefined;
  }

  const rebuiltRuns: TextRun[] = [];
  for (const item of sliced) {
    rebuiltRuns.push({ text: item.ch, ...item.style });
  }
  const compacted = compactTextRuns(rebuiltRuns);
  return compacted.length > 0 ? compacted : undefined;
}

/**
 * Retorna os trechos (runs) efetivos para renderização segura de uma nota.
 */
export function getNoteTextRuns(
  message: string,
  rawStyle?: NoteStyle | null,
): TextRun[] {
  const style = normalizeNoteStyle(rawStyle, message);
  if (style.runs && style.runs.length > 0) {
    return style.runs;
  }
  const base = sanitizeRunStyle(style as unknown as Record<string, unknown>);
  return [{ text: message, ...base }];
}

/**
 * Normaliza e valida estritamente o estilo tipográfico de um recado usando allowlist.
 * Qualquer valor desconhecido ou inválido retorna com segurança ao padrão.
 */
export function normalizeNoteStyle(
  raw: unknown,
  expectedMessage?: string,
): NoteStyle {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_NOTE_STYLE };
  }
  const obj = raw as Record<string, unknown>;
  const color =
    typeof obj.color === 'string' && INK_COLOR_SET.has(obj.color)
      ? (obj.color as NoteInkColor)
      : DEFAULT_NOTE_STYLE.color;
  const size =
    typeof obj.size === 'string' && FONT_SIZE_SET.has(obj.size)
      ? (obj.size as NoteFontSize)
      : DEFAULT_NOTE_STYLE.size;
  const align =
    typeof obj.align === 'string' && TEXT_ALIGN_SET.has(obj.align)
      ? (obj.align as NoteTextAlign)
      : DEFAULT_NOTE_STYLE.align;
  const paper =
    typeof obj.paper === 'string' && PAPER_COLOR_SET.has(obj.paper)
      ? (obj.paper as NotePaperColor)
      : DEFAULT_NOTE_PAPER;

  let runs: TextRun[] | undefined;
  if (Array.isArray(obj.runs) && obj.runs.length > 0 && obj.runs.length <= 200) {
    const candidateRuns: TextRun[] = [];
    let valid = true;
    for (const item of obj.runs) {
      if (!item || typeof item !== 'object') {
        valid = false;
        break;
      }
      const r = item as Record<string, unknown>;
      if (typeof r.text !== 'string' || hasDisallowedControlChars(normalizeLineEndings(r.text))) {
        valid = false;
        break;
      }
      candidateRuns.push({
        text: normalizeLineEndings(r.text),
        ...sanitizeRunStyle(r),
      });
    }
    if (valid) {
      const compacted = compactTextRuns(candidateRuns);
      if (expectedMessage !== undefined) {
        const joined = compacted.map((r) => r.text).join('');
        if (joined === expectedMessage && compacted.length > 0) {
          runs = compacted;
        } else {
          runs = normalizeRunsToMessage(compacted, expectedMessage);
        }
      } else if (compacted.length > 0) {
        runs = compacted;
      }
    }
  }

  const normalized: NoteStyle = {
    bold: obj.bold === true,
    italic: obj.italic === true,
    underline: obj.underline === true,
    color,
    size,
    align,
    paper,
  };
  if (runs && runs.length > 0) {
    normalized.runs = runs;
  }
  return normalized;
}

export function isDefaultNoteStyle(style: NoteStyle): boolean {
  if ((style.paper ?? DEFAULT_NOTE_PAPER) !== DEFAULT_NOTE_PAPER) {
    return false;
  }
  if (style.runs && style.runs.length > 0) {
    const hasAnyStyledRun = style.runs.some(
      (r) =>
        r.bold === true ||
        r.italic === true ||
        r.underline === true ||
        (r.color && r.color !== 'ink') ||
        (r.size && r.size !== 'md'),
    );
    if (hasAnyStyledRun) return false;
  }
  return (
    !style.bold &&
    !style.italic &&
    !style.underline &&
    style.color === DEFAULT_NOTE_STYLE.color &&
    style.size === DEFAULT_NOTE_STYLE.size &&
    style.align === DEFAULT_NOTE_STYLE.align
  );
}

export function serializeNoteStyle(
  raw: unknown,
  expectedMessage?: string,
): string | null {
  const normalized = normalizeNoteStyle(raw, expectedMessage);
  if (isDefaultNoteStyle(normalized)) {
    return null;
  }
  return JSON.stringify(normalized);
}

export function parseNoteStyleJson(
  raw: string | null | undefined,
  expectedMessage?: string,
): NoteStyle {
  if (!raw || typeof raw !== 'string') {
    return { ...DEFAULT_NOTE_STYLE };
  }
  try {
    return normalizeNoteStyle(JSON.parse(raw), expectedMessage);
  } catch {
    return { ...DEFAULT_NOTE_STYLE };
  }
}

const graphemeSegmenter: Intl.Segmenter | null =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('pt-BR', { granularity: 'grapheme' })
    : null;

/**
 * Normaliza quebras de linha (CRLF/CR -> LF) e substitui tabs por espaço simples,
 * sem alterar o conteúdo textual legítimo do usuário.
 */
export function normalizeLineEndings(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').replace(/\t/g, ' ');
}

/**
 * Conta caracteres percebidos pelo usuário (grapheme clusters).
 * Ex.: "👨‍👩‍👧‍👦" = 1, "👏🏽" = 1, "a\u0301" = 1.
 */
export function countUserChars(text: string): number {
  const normalized = normalizeLineEndings(text);
  if (normalized.length === 0) {
    return 0;
  }
  if (graphemeSegmenter) {
    let count = 0;
    for (const seg of graphemeSegmenter.segment(normalized)) {
      if (seg.segment.length > 0) {
        count += 1;
      }
    }
    return count;
  }
  return Array.from(normalized).length;
}

/**
 * Verifica se há caracteres de controle inválidos (C0/C1 exceto LF).
 */
export function hasDisallowedControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x0a) {
      continue;
    }
    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

export interface MessageValidationResult {
  ok: boolean;
  normalized: string;
  charCount: number;
  errorCode?: 'EMPTY' | 'TOO_LONG' | 'INVALID_CHARS';
  errorMessage?: string;
}

/**
 * Valida uma mensagem de recado com regras idênticas no navegador e no Worker.
 * Não interpreta nem renderiza HTML — recados são texto puro.
 */
export function validateMessage(raw: string): MessageValidationResult {
  const withNormalizedLines = normalizeLineEndings(raw);
  if (hasDisallowedControlChars(withNormalizedLines)) {
    return {
      ok: false,
      normalized: '',
      charCount: countUserChars(withNormalizedLines),
      errorCode: 'INVALID_CHARS',
      errorMessage: 'A mensagem contém caracteres de controle inválidos.',
    };
  }

  // Limita quebras consecutivas excessivas para evitar deformação visual, mantendo intenção do usuário.
  const collapsedNewlines = withNormalizedLines.replace(/\n{4,}/g, '\n\n\n');
  const trimmed = collapsedNewlines.trim();
  const charCount = countUserChars(trimmed);

  if (charCount === 0) {
    return {
      ok: false,
      normalized: '',
      charCount: 0,
      errorCode: 'EMPTY',
      errorMessage: 'Escreva um recado antes de colocar no mural.',
    };
  }

  if (charCount > MAX_MESSAGE_CHARS) {
    return {
      ok: false,
      normalized: trimmed,
      charCount,
      errorCode: 'TOO_LONG',
      errorMessage: `O recado pode ter no máximo ${MAX_MESSAGE_CHARS} caracteres.`,
    };
  }

  return {
    ok: true,
    normalized: trimmed,
    charCount,
  };
}
