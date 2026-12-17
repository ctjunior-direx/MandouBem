import type { Theme } from '../lib/theme';

const SVG_NS = 'http://www.w3.org/2000/svg';

function createSvg(
  viewBox: string,
  size: number,
  paths: Array<{
    tag: 'path' | 'rect' | 'circle' | 'line' | 'polyline';
    attrs: Record<string, string>;
  }>,
): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.9');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');

  for (const item of paths) {
    const node = document.createElementNS(SVG_NS, item.tag);
    for (const [k, v] of Object.entries(item.attrs)) {
      node.setAttribute(k, v);
    }
    svg.appendChild(node);
  }
  return svg;
}

/**
 * Ícone solicitado: pilha de folhas em branco + lápis (escrever novo recado).
 */
export function createWritePaperPencilIcon(): SVGSVGElement {
  return createSvg('0 0 24 24', 24, [
    // Folha de trás (pilha)
    {
      tag: 'path',
      attrs: { d: 'M7 4h9a2 2 0 0 1 2 2v2' },
    },
    // Folha da frente em branco
    {
      tag: 'path',
      attrs: { d: 'M14 20H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v2' },
    },
    // Lápis inclinado sobre a folha
    {
      tag: 'path',
      attrs: {
        d: 'M18.7 11.3a1.6 1.6 0 0 1 2.26 2.26l-5.6 5.6-3.16.9.9-3.16 5.6-5.6Z',
      },
    },
  ]);
}

/**
 * Ícone solicitado: modo apresentação (tela de projeção com play).
 */
export function createPresentationIcon(): SVGSVGElement {
  return createSvg('0 0 24 24', 24, [
    { tag: 'rect', attrs: { x: '3', y: '4', width: '18', height: '12', rx: '2' } },
    { tag: 'line', attrs: { x1: '12', y1: '16', x2: '12', y2: '20' } },
    { tag: 'line', attrs: { x1: '8', y1: '20', x2: '16', y2: '20' } },
    { tag: 'path', attrs: { d: 'M10.5 7.8 14.8 10l-4.3 2.2V7.8Z', fill: 'currentColor' } },
  ]);
}

export function createThemeIcon(currentTheme: Theme): SVGSVGElement {
  if (currentTheme === 'dark') {
    // Sol (próxima ação: ativar tema claro)
    return createSvg('0 0 24 24', 20, [
      { tag: 'circle', attrs: { cx: '12', cy: '12', r: '4' } },
      { tag: 'line', attrs: { x1: '12', y1: '2.5', x2: '12', y2: '5' } },
      { tag: 'line', attrs: { x1: '12', y1: '19', x2: '12', y2: '21.5' } },
      { tag: 'line', attrs: { x1: '4.9', y1: '4.9', x2: '6.7', y2: '6.7' } },
      { tag: 'line', attrs: { x1: '17.3', y1: '17.3', x2: '19.1', y2: '19.1' } },
      { tag: 'line', attrs: { x1: '2.5', y1: '12', x2: '5', y2: '12' } },
      { tag: 'line', attrs: { x1: '19', y1: '12', x2: '21.5', y2: '12' } },
      { tag: 'line', attrs: { x1: '4.9', y1: '19.1', x2: '6.7', y2: '17.3' } },
      { tag: 'line', attrs: { x1: '17.3', y1: '6.7', x2: '19.1', y2: '4.9' } },
    ]);
  }
  // Lua (próxima ação: ativar tema escuro)
  return createSvg('0 0 24 24', 20, [
    {
      tag: 'path',
      attrs: { d: 'M20.2 14.5A8.2 8.2 0 1 1 9.5 3.8a6.7 6.7 0 0 0 10.7 10.7Z' },
    },
  ]);
}

/**
 * Palco animado com Sol e Lua empilhados para transição rotacional suave (sem reconstruir o DOM).
 * Compatível com forced-colors: active (stroke="currentColor", sem masks/filtros frágeis).
 */
export function createAnimatedThemeIcon(): HTMLSpanElement {
  const stage = document.createElement('span');
  stage.className = 'theme-icon-stage';
  stage.setAttribute('aria-hidden', 'true');

  // Sol (exibido no tema escuro -> ação: ativar tema claro)
  const sunSvg = createSvg('0 0 24 24', 20, [
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '4', class: 'theme-sun-core' } },
  ]);
  sunSvg.classList.add('theme-icon', 'theme-icon--sun');

  const raysGroup = document.createElementNS(SVG_NS, 'g');
  raysGroup.setAttribute('class', 'theme-sun-rays');
  const rayCoords: Array<[string, string, string, string]> = [
    ['12', '2.5', '12', '5'],
    ['12', '19', '12', '21.5'],
    ['4.9', '4.9', '6.7', '6.7'],
    ['17.3', '17.3', '19.1', '19.1'],
    ['2.5', '12', '5', '12'],
    ['19', '12', '21.5', '12'],
    ['4.9', '19.1', '6.7', '17.3'],
    ['17.3', '6.7', '19.1', '4.9'],
  ];
  for (const [x1, y1, x2, y2] of rayCoords) {
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', x1);
    line.setAttribute('y1', y1);
    line.setAttribute('x2', x2);
    line.setAttribute('y2', y2);
    raysGroup.appendChild(line);
  }
  sunSvg.appendChild(raysGroup);

  // Lua (exibida no tema claro -> ação: ativar tema escuro)
  const moonSvg = createSvg('0 0 24 24', 20, [
    {
      tag: 'path',
      attrs: { d: 'M20.2 14.5A8.2 8.2 0 1 1 9.5 3.8a6.7 6.7 0 0 0 10.7 10.7Z' },
    },
  ]);
  moonSvg.classList.add('theme-icon', 'theme-icon--moon');

  stage.appendChild(sunSvg);
  stage.appendChild(moonSvg);
  return stage;
}

export function createCloseIcon(): SVGSVGElement {
  return createSvg('0 0 24 24', 20, [
    { tag: 'line', attrs: { x1: '6', y1: '6', x2: '18', y2: '18' } },
    { tag: 'line', attrs: { x1: '18', y1: '6', x2: '6', y2: '18' } },
  ]);
}

export function createImageIcon(size = 14): SVGSVGElement {
  return createSvg('0 0 24 24', size, [
    { tag: 'rect', attrs: { x: '3', y: '4', width: '18', height: '16', rx: '2' } },
    { tag: 'circle', attrs: { cx: '8.5', cy: '9.5', r: '1.5' } },
    { tag: 'path', attrs: { d: 'm21 16-5-5-4.5 4.5-2.5-2.5L3 19' } },
  ]);
}

export function createPrevIcon(): SVGSVGElement {
  return createSvg('0 0 24 24', 18, [
    { tag: 'polyline', attrs: { points: '15 18 9 12 15 6' } },
  ]);
}

export function createNextIcon(): SVGSVGElement {
  return createSvg('0 0 24 24', 18, [
    { tag: 'polyline', attrs: { points: '9 18 15 12 9 6' } },
  ]);
}

export function createPlayIcon(): SVGSVGElement {
  return createSvg('0 0 24 24', 18, [
    { tag: 'path', attrs: { d: 'M7 5.5 18.5 12 7 18.5V5.5Z', fill: 'currentColor' } },
  ]);
}

export function createPauseIcon(): SVGSVGElement {
  return createSvg('0 0 24 24', 18, [
    { tag: 'rect', attrs: { x: '6', y: '5', width: '4', height: '14', rx: '1', fill: 'currentColor' } },
    { tag: 'rect', attrs: { x: '14', y: '5', width: '4', height: '14', rx: '1', fill: 'currentColor' } },
  ]);
}

export function createTrashIcon(): SVGSVGElement {
  return createSvg('0 0 24 24', 18, [
    { tag: 'polyline', attrs: { points: '3 6 5 6 21 6' } },
    { tag: 'path', attrs: { d: 'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2' } },
    { tag: 'path', attrs: { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' } },
  ]);
}

export function createMoveIcon(size = 18): SVGSVGElement {
  return createSvg('0 0 24 24', size, [
    { tag: 'polyline', attrs: { points: '5 9 2 12 5 15' } },
    { tag: 'polyline', attrs: { points: '9 5 12 2 15 5' } },
    { tag: 'polyline', attrs: { points: '15 19 12 22 9 19' } },
    { tag: 'polyline', attrs: { points: '19 9 22 12 19 15' } },
    { tag: 'line', attrs: { x1: '2', y1: '12', x2: '22', y2: '12' } },
    { tag: 'line', attrs: { x1: '12', y1: '2', x2: '12', y2: '22' } },
  ]);
}

export function createChevronDownIcon(size = 18): SVGSVGElement {
  return createSvg('0 0 24 24', size, [
    { tag: 'polyline', attrs: { points: '6 9 12 15 18 9' } },
  ]);
}

export function createAlignLeftIcon(size = 16): SVGSVGElement {
  return createSvg('0 0 24 24', size, [
    { tag: 'line', attrs: { x1: '4', y1: '6', x2: '20', y2: '6' } },
    { tag: 'line', attrs: { x1: '4', y1: '12', x2: '15', y2: '12' } },
    { tag: 'line', attrs: { x1: '4', y1: '18', x2: '18', y2: '18' } },
  ]);
}

export function createAlignCenterIcon(size = 16): SVGSVGElement {
  return createSvg('0 0 24 24', size, [
    { tag: 'line', attrs: { x1: '4', y1: '6', x2: '20', y2: '6' } },
    { tag: 'line', attrs: { x1: '7', y1: '12', x2: '17', y2: '12' } },
    { tag: 'line', attrs: { x1: '5', y1: '18', x2: '19', y2: '18' } },
  ]);
}

export function createEditPencilIcon(size = 17): SVGSVGElement {
  return createSvg('0 0 24 24', size, [
    { tag: 'path', attrs: { d: 'M12 20h9' } },
    {
      tag: 'path',
      attrs: {
        d: 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5Z',
      },
    },
  ]);
}

export function createSoundOnIcon(size = 19): SVGSVGElement {
  return createSvg('0 0 24 24', size, [
    { tag: 'path', attrs: { d: 'M11 5 6 9H3v6h3l5 4V5Z' } },
    { tag: 'path', attrs: { d: 'M15.5 8.5a5 5 0 0 1 0 7' } },
    { tag: 'path', attrs: { d: 'M18.8 5.8a9 9 0 0 1 0 12.4' } },
  ]);
}

export function createSoundOffIcon(size = 19): SVGSVGElement {
  return createSvg('0 0 24 24', size, [
    { tag: 'path', attrs: { d: 'M11 5 6 9H3v6h3l5 4V5Z' } },
    { tag: 'line', attrs: { x1: '22', y1: '9', x2: '16', y2: '15' } },
    { tag: 'line', attrs: { x1: '16', y1: '9', x2: '22', y2: '15' } },
  ]);
}

export function createFullscreenEnterIcon(size = 18): SVGSVGElement {
  return createSvg('0 0 24 24', size, [
    { tag: 'polyline', attrs: { points: '15 3 21 3 21 9' } },
    { tag: 'polyline', attrs: { points: '9 21 3 21 3 15' } },
    { tag: 'line', attrs: { x1: '21', y1: '3', x2: '14', y2: '10' } },
    { tag: 'line', attrs: { x1: '3', y1: '21', x2: '10', y2: '14' } },
  ]);
}

export function createFullscreenExitIcon(size = 18): SVGSVGElement {
  return createSvg('0 0 24 24', size, [
    { tag: 'polyline', attrs: { points: '4 14 10 14 10 20' } },
    { tag: 'polyline', attrs: { points: '20 10 14 10 14 4' } },
    { tag: 'line', attrs: { x1: '14', y1: '10', x2: '21', y2: '3' } },
    { tag: 'line', attrs: { x1: '3', y1: '21', x2: '10', y2: '14' } },
  ]);
}
