import { describe, expect, it } from 'vitest';
import {
  BOARD_H,
  BOARD_W,
  describeBoardRegion,
  evaluateBoardPlacement,
  findVacantSpots,
  getVisibleLayerCount,
  PIN_CENTER_OFFSET_Y,
  validateNewStackPosition,
} from '../src/shared/board-geometry';

describe('board-geometry', () => {
  const existing = [
    { id: 'stack-a', x: 250, y: 240 },
    { id: 'stack-b', x: 620, y: 340 },
  ];

  it('creates a new stack on a vacant spot inside cork margins', () => {
    const result = evaluateBoardPlacement(820, 200, existing);
    expect(result).toEqual({ kind: 'new-stack', x: 820, y: 200 });
  });

  it('rejects coordinates outside the cork board or too close to the wood frame', () => {
    expect(evaluateBoardPlacement(-10, 200, existing)).toEqual({
      kind: 'invalid-outside',
    });
    expect(evaluateBoardPlacement(BOARD_W + 5, 200, existing)).toEqual({
      kind: 'invalid-outside',
    });
    expect(evaluateBoardPlacement(40, 40, existing)).toEqual({
      kind: 'invalid-outside',
    });
    expect(evaluateBoardPlacement(500, BOARD_H - 20, existing)).toEqual({
      kind: 'invalid-outside',
    });
  });

  it('merges into an existing stack when targeting the pushpin', () => {
    const pinY = 240 + PIN_CENTER_OFFSET_Y;
    const result = evaluateBoardPlacement(250, pinY, existing);
    expect(result).toEqual({
      kind: 'merge-stack',
      stackId: 'stack-a',
      targetZone: 'pin',
    });
  });

  it('merges into an existing stack when targeting the exposed top or right edge tab', () => {
    // Exposed right edge of stack-a (x=250, right=330)
    const rightEdge = evaluateBoardPlacement(332, 250, existing);
    expect(rightEdge).toEqual({
      kind: 'merge-stack',
      stackId: 'stack-a',
      targetZone: 'edge',
    });

    // Exposed top edge away from pin
    const topEdge = evaluateBoardPlacement(190, 162, existing);
    expect(topEdge).toEqual({
      kind: 'merge-stack',
      stackId: 'stack-a',
      targetZone: 'edge',
    });
  });

  it('merges into an existing stack when hovering directly over the paper body', () => {
    // Center of stack-a paper body now stacks directly onto stack-a
    const bodyResult = evaluateBoardPlacement(250, 255, existing);
    expect(bodyResult).toEqual({
      kind: 'merge-stack',
      stackId: 'stack-a',
      targetZone: 'edge',
    });
  });

  it('rejects new stack spots that collide with an existing stack footprint', () => {
    // Nearby vacant point outside stack-b edge tab (right=700, outer reach=714) but still colliding (dx=120 < 176)
    const nearby = evaluateBoardPlacement(740, 360, existing);
    expect(nearby).toEqual({
      kind: 'invalid-overlap',
      conflictingStackId: 'stack-b',
    });
  });

  it('server validator rejects non-integers, out of bounds, and collisions', () => {
    expect(validateNewStackPosition(250.5, 240, existing)).toEqual({
      ok: false,
      reason: 'OUT_OF_BOUNDS',
    });
    expect(validateNewStackPosition(50, 50, existing)).toEqual({
      ok: false,
      reason: 'OUT_OF_BOUNDS',
    });
    expect(validateNewStackPosition(260, 245, existing)).toEqual({
      ok: false,
      reason: 'COLLISION',
    });
    expect(validateNewStackPosition(840, 180, existing)).toEqual({
      ok: true,
      x: 840,
      y: 180,
    });
  });

  it('findVacantSpots returns valid non-overlapping spots', () => {
    const spots = findVacantSpots(existing, 6);
    expect(spots.length).toBeGreaterThan(0);
    for (const spot of spots) {
      expect(validateNewStackPosition(spot.x, spot.y, existing).ok).toBe(true);
    }
  });

  it('caps visible paper layers at 3 while keeping real stack count separate', () => {
    expect(getVisibleLayerCount(1)).toBe(1);
    expect(getVisibleLayerCount(2)).toBe(2);
    expect(getVisibleLayerCount(3)).toBe(3);
    expect(getVisibleLayerCount(7)).toBe(3);
    expect(getVisibleLayerCount(42)).toBe(3);
  });

  it('describes canonical board regions deterministically for selectable vacant slots', () => {
    expect(describeBoardRegion(132, 128)).toBe('Parte superior à esquerda');
    expect(describeBoardRegion(500, 312)).toBe('Meio no centro');
    expect(describeBoardRegion(868, 496)).toBe('Parte inferior à direita');
  });
});
