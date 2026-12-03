import { describe, expect, it } from 'vitest';
import {
  dragPosition,
  intersects,
  screenToWorld,
  snapToGrid,
  visibleWorld,
  worldToScreen,
  zoomAt,
} from './geometry.js';

const camera = { offset: { x: -72.5, y: 117.25 }, zoom: 1.75 };

describe('canvas geometry', () => {
  it('snaps in world coordinates at both sides of the origin', () => {
    expect(snapToGrid({ x: -49, y: 48 })).toEqual({ x: -64, y: 64 });
    expect(snapToGrid({ x: -1, y: 1 })).toEqual({ x: 0, y: 0 });
  });
  it('round-trips negative and fractional world coordinates with a shifted viewport', () => {
    const world = { x: -23.7, y: 81.4 };
    const result = screenToWorld(worldToScreen(world, camera), camera);
    expect(result.x).toBeCloseTo(world.x, 10);
    expect(result.y).toBeCloseTo(world.y, 10);
  });

  it.each([
    [10, 4],
    [0.01, 0.1],
  ])('clamps zoom %s to %s and preserves the cursor anchor', (requested, limit) => {
    const cursor = { x: 261, y: 70 };
    const next = zoomAt(camera, cursor, requested);
    expect(next.zoom).toBe(limit);
    const screen = worldToScreen(screenToWorld(cursor, camera), next);
    expect(screen.x).toBeCloseTo(cursor.x, 10);
    expect(screen.y).toBeCloseTo(cursor.y, 10);
  });

  it('retains the original grip point and clamps positions to the supported world', () => {
    const screen = worldToScreen({ x: 250, y: -100 }, camera);
    expect(dragPosition(screen, camera, { x: 11, y: 22 })).toEqual({ x: 239, y: -122 });
    expect(dragPosition({ x: 10_000_000, y: -10_000_000 }, camera, { x: 0, y: 0 })).toEqual({
      x: 1_000_000,
      y: -1_000_000,
    });
  });

  it('includes the overscan boundary and omits fully offscreen nodes', () => {
    const world = visibleWorld(
      { offset: { x: 200, y: 300 }, zoom: 2 },
      { width: 800, height: 600 },
    );
    expect(world).toEqual({ x: -164, y: -214, width: 528, height: 428 });
    expect(intersects({ x: 364, y: -10, width: 32, height: 32 }, world)).toBe(true);
    expect(intersects({ x: 365, y: -10, width: 32, height: 32 }, world)).toBe(false);
  });
});
