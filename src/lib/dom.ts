import { getNoteTextRuns, normalizeNoteStyle } from '../shared/text-rules';
import type { NoteStyle, TextRunStyle } from '../shared/types';

/**
 * Utilitários seguros de criação de DOM.
 * Nunca insere texto de usuário via innerHTML.
 */

let svgIdSeq = 0;

export function nextUniqueSvgId(prefix: string): string {
  svgIdSeq += 1;
  return `${prefix}-${svgIdSeq}`;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | boolean | null | undefined>,
  children?: Array<Node | string | null | undefined>,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      if (value === true) {
        node.setAttribute(key, '');
      } else {
        node.setAttribute(key, value);
      }
    }
  }
  if (children) {
    for (const child of children) {
      if (child === null || child === undefined) continue;
      if (typeof child === 'string') {
        node.appendChild(document.createTextNode(child));
      } else {
        node.appendChild(child);
      }
    }
  }
  return node;
}

export function clearChildren(container: Element): void {
  while (container.firstChild) {
    container.removeChild(container.firstChild);
  }
}

/**
 * Aplica atributos data-* seguros para estilização controlada de um trecho ou bloco.
 */
export function applyRunStyleAttrs(
  target: HTMLElement,
  style?: TextRunStyle | null,
): void {
  target.setAttribute('data-note-bold', style?.bold ? 'true' : 'false');
  target.setAttribute('data-note-italic', style?.italic ? 'true' : 'false');
  target.setAttribute('data-note-underline', style?.underline ? 'true' : 'false');
  target.setAttribute('data-note-color', style?.color ?? 'ink');
  target.setAttribute('data-note-size', style?.size ?? 'md');
}

/**
 * Aplica atributos data-* seguros para estilização controlada do texto do recado
 * (negrito, itálico, sublinhado, cor da tinta, tamanho e alinhamento).
 */
export function applyNoteStyleAttrs(
  target: HTMLElement,
  rawStyle?: NoteStyle | null,
): void {
  const style = normalizeNoteStyle(rawStyle);
  target.setAttribute('data-note-bold', style.bold ? 'true' : 'false');
  target.setAttribute('data-note-italic', style.italic ? 'true' : 'false');
  target.setAttribute('data-note-underline', style.underline ? 'true' : 'false');
  target.setAttribute('data-note-color', style.color);
  target.setAttribute('data-note-size', style.size);
  target.setAttribute('data-note-align', style.align);
}

/**
 * Renderiza com segurança (sem innerHTML) uma mensagem com trechos formatados
 * individualmente (palavras/letras com cor, tamanho, negrito, itálico e sublinhado).
 */
export function renderFormattedNoteText(
  container: HTMLElement,
  message: string,
  rawStyle?: NoteStyle | null,
): void {
  clearChildren(container);
  const style = normalizeNoteStyle(rawStyle, message);
  container.setAttribute('data-note-align', style.align);

  // Mantém atributos no container quando há um único estilo uniforme (retrocompatível)
  const runs = getNoteTextRuns(message, style);
  if (runs.length === 1 && runs[0]) {
    applyRunStyleAttrs(container, runs[0]);
  } else {
    applyNoteStyleAttrs(container, { ...style, bold: false, italic: false, underline: false, color: 'ink', size: 'md' });
  }

  for (const run of runs) {
    const span = document.createElement('span');
    span.setAttribute('class', 'note-run');
    applyRunStyleAttrs(span, run);
    span.appendChild(document.createTextNode(run.text));
    container.appendChild(span);
  }
}
