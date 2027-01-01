import { describe, expect, it } from 'vitest';
import type { RobotMarkerItem } from '@/ui/panels/oscilloscope/oscilloscopeTypes';
import { layoutMarkerWireframes } from '../markerLayout';
import { createCameraBasis, projectPoint, projectPolygon, projectSegment } from '../perspective';

const eye = { x: 0, y: 0, z: 0 };
const forward = { x: 0, y: 1, z: 0 };
const up = { x: 0, y: 0, z: 1 };
const viewport = { viewportWidth: 100, viewportHeight: 100, fovDeg: 90 };
const camera = createCameraBasis(eye, forward, up, viewport)!;

describe('right-handed Z-up projection', () => {
  it('rejects degenerate cameras but keeps the axes distinct when looking straight down', () => {
    expect(createCameraBasis(eye, eye, up, viewport)).toBeNull();
    expect(createCameraBasis(eye, forward, up, { ...viewport, viewportWidth: 0 })).toBeNull();
    const overhead = createCameraBasis(up, eye, up, viewport)!;
    expect(projectPoint(overhead, eye)).toEqual({ x: 50, y: 50, depth: 1 });
    expect(projectPoint(overhead, { ...eye, x: 0.1 })?.x).toBeGreaterThan(50);
    expect(projectPoint(overhead, { ...eye, y: 0.1 })?.y).toBeLessThan(50);
  });

  it('clips edges in either direction and retains the visible part of a face at 5 cm', () => {
    const a = { x: -0.01, y: 0, z: -0.01 };
    const b = { x: 0.02, y: 0.1, z: 0 };
    const c = { x: 0, y: 0.1, z: 0.02 };
    const style = { stroke: '#FFF', strokeWidth: 2, dashed: true };
    expect(projectPoint(camera, { ...a, y: 0.05 })).toBeNull();
    expect(projectSegment(camera, a, eye, style)).toBeNull();
    const edge = projectSegment(camera, a, b, style)!;
    expect(edge.x1).toBeCloseTo(55);
    expect(edge.y1).toBeCloseTo(55);
    expect(projectSegment(camera, b, a, style)).toMatchObject({
      ...style, x1: edge.x2, y1: edge.y2, x2: edge.x1, y2: edge.y1,
    });
    expect(projectPolygon(camera, [a, b, c], '#FFF', 0.3)).toEqual({
      points: '55.0,55.0 60.0,50.0 50.0,40.0 45.0,45.0', fill: '#FFF', fillOpacity: 0.3,
    });
  });

  it('keeps equal-height labels in input order and separates each side independently', () => {
    const cam = createCameraBasis(eye, forward, up, {
      ...viewport, viewportWidth: 1000, viewportHeight: 500,
    })!;
    const marker = (id: string, x: number): RobotMarkerItem => ({
      id, label: id, link: 'base_link', category: 'electronics', shape: 'module',
      localXyz: [x, 1, 0], color: '#00D4FF',
    });
    const markers = [marker('A', 0), marker('B', 0.75), marker('C', 0), marker('offscreen', 3)];
    const projected = layoutMarkerWireframes(cam, markers, ({ localXyz }) => ({
      worldPos: { x: localXyz[0], y: localXyz[1], z: localXyz[2] },
      worldQuat: { x: 0, y: 0, z: 0, w: 1 },
      pose6Dof: { xyz: localXyz, rpyDeg: [0, 0, 0] },
    }));
    expect(projected.map((p) => [p.marker.id, p.alignRight, p.labelY])).toEqual([
      ['A', true, 234], ['B', false, 234], ['C', true, 260],
    ]);
  });
});
