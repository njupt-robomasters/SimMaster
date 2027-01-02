import { describe, expect, it } from 'vitest';
import {
  BUILTIN_ARENA_COORDINATE_FRAMES,
  getArenaCoordinateFrame,
  normalizedArenaUVToWorld,
  quatYUpToZUp,
  quatZUpToYUp,
  refereeHeadingDegToWorldYawRad,
  registerArenaFramesFromManifest,
  worldOffsetFromArenaCenter,
  worldPosToReferee0x0203,
  worldToNormalizedArenaUV,
  worldYawRadToRefereeHeadingDeg,
  worldYawToScreenRad,
  yUpToZUp,
  zUpToYUp,
} from '../ArenaCoordinateFrame';

describe('ArenaCoordinateFrame single-source coordinate truth', () => {
  it('defines Red bottom-left (0,0,0) for competition arenas and center (0,0,0) for lab_flat', () => {
    const f7 = getArenaCoordinateFrame('rmuc2027_7v7');
    expect(f7.originMode).toBe('red-bottom-left');
    expect(f7.widthX).toBe(28);
    expect(f7.depthY).toBe(15);
    expect(f7.bounds).toEqual({ minX: 0, maxX: 28, minY: 0, maxY: 15 });
    expect(f7.playableBounds).toEqual({ minX: 0.06, maxX: 27.94, minY: 0.06, maxY: 14.94 });
    expect(f7.centerZUp).toEqual({ x: 14, y: 7.5, z: 0 });
    expect(f7.centerYUp).toEqual({ x: 14, y: 0, z: -7.5 });
    expect(f7.infinite).toBe(false);

    const f3 = getArenaCoordinateFrame('rmul2027_3v3');
    expect(f3.originMode).toBe('red-bottom-left');
    expect(f3.bounds).toEqual({ minX: 0, maxX: 12, minY: 0, maxY: 8 });
    expect(f3.centerZUp).toEqual({ x: 6, y: 4, z: 0 });
    expect(f3.centerYUp).toEqual({ x: 6, y: 0, z: -4 });

    const f1 = getArenaCoordinateFrame('rmul2027_1v1');
    expect(f1.originMode).toBe('red-bottom-left');
    expect(f1.bounds).toEqual({ minX: 0, maxX: 5, minY: 0, maxY: 5 });
    expect(f1.centerZUp).toEqual({ x: 2.5, y: 2.5, z: 0 });
    expect(f1.centerYUp).toEqual({ x: 2.5, y: 0, z: -2.5 });

    const lab = getArenaCoordinateFrame('lab_flat');
    expect(lab.originMode).toBe('center');
    expect(lab.bounds).toEqual({ minX: -16, maxX: 16, minY: -16, maxY: 16 });
    expect(lab.centerZUp).toEqual({ x: 0, y: 0, z: 0 });
    expect(lab.centerYUp).toEqual({ x: 0, y: 0, z: 0 });
    expect(lab.infinite).toBe(true);
  });

  it('supports manifest-driven arena coordinate frame registration', () => {
    registerArenaFramesFromManifest([
      {
        id: 'custom_test_arena',
        originMode: 'red-bottom-left',
        sizeM: [20, 10],
        wallMarginM: 0.1,
        infinite: false,
      },
    ]);
    const custom = getArenaCoordinateFrame('custom_test_arena');
    expect(custom.originMode).toBe('red-bottom-left');
    expect(custom.bounds).toEqual({ minX: 0, maxX: 20, minY: 0, maxY: 10 });
    expect(custom.centerYUp).toEqual({ x: 10, y: 0, z: -5 });
    expect(custom.playableBounds).toEqual({ minX: 0.1, maxX: 19.9, minY: 0.1, maxY: 9.9 });
  });

  it('round-trips Z-up <-> Y-up vectors and quaternions losslessly', () => {
    const samples = [
      { x: 0, y: 0, z: 0 },
      { x: 2.389, y: 7.5, z: 1.3203 },
      { x: 25.611, y: 11.364, z: 0.5 },
      { x: -3.2, y: -4.8, z: 2.1 },
    ];
    for (const v of samples) {
      const yUp = zUpToYUp(v);
      expect(yUp).toEqual({ x: v.x, y: v.z, z: v.y === 0 ? 0 : -v.y });
      expect(yUpToZUp(yUp)).toEqual(v);
    }

    const q = { x: 0.1, y: -0.2, z: 0.7, w: 0.678232998 };
    const round = quatYUpToZUp(quatZUpToYUp(q));
    const norm = Math.hypot(q.x, q.y, q.z, q.w);
    expect(round.x).toBeCloseTo(q.x / norm, 6);
    expect(round.y).toBeCloseTo(q.y / norm, 6);
    expect(round.z).toBeCloseTo(q.z / norm, 6);
    expect(round.w).toBeCloseTo(q.w / norm, 6);
  });

  it('computes official 2027 0x0203 heading (North=0, East/Red->Blue=90, South=180, West=270)', () => {
    expect(worldYawRadToRefereeHeadingDeg(Math.PI / 2)).toBeCloseTo(0, 6);
    expect(worldYawRadToRefereeHeadingDeg(0)).toBeCloseTo(90, 6);
    expect(worldYawRadToRefereeHeadingDeg(-Math.PI / 2)).toBeCloseTo(180, 6);
    expect(worldYawRadToRefereeHeadingDeg(Math.PI)).toBeCloseTo(270, 6);
    expect(worldYawRadToRefereeHeadingDeg(-Math.PI)).toBeCloseTo(270, 6);
    expect(worldYawRadToRefereeHeadingDeg(Math.PI / 4)).toBeCloseTo(45, 6);

    for (const deg of [0, 30, 90, 135, 180, 225, 270, 315]) {
      const yaw = refereeHeadingDegToWorldYawRad(deg);
      expect(worldYawRadToRefereeHeadingDeg(yaw)).toBeCloseTo(deg, 5);
    }

    expect(worldPosToReferee0x0203(2.389, 7.5)).toEqual({ x: 2.389, y: 7.5 });
  });

  it('maps arena world coordinates to normalized 2D map UV without mirror flips', () => {
    for (const frame of Object.values(BUILTIN_ARENA_COORDINATE_FRAMES)) {
      // Bottom-left -> (u=0, v=1), top-right -> (u=1, v=0), center -> (0.5, 0.5)
      expect(worldToNormalizedArenaUV(frame.bounds.minX, frame.bounds.minY, frame)).toEqual({ u: 0, v: 1 });
      expect(worldToNormalizedArenaUV(frame.bounds.maxX, frame.bounds.maxY, frame)).toEqual({ u: 1, v: 0 });
      expect(worldToNormalizedArenaUV(frame.centerZUp.x, frame.centerZUp.y, frame)).toEqual({ u: 0.5, v: 0.5 });

      const sample = { x: frame.centerZUp.x + 1.25, y: frame.centerZUp.y - 0.75 };
      const uv = worldToNormalizedArenaUV(sample.x, sample.y, frame);
      const back = normalizedArenaUVToWorld(uv.u, uv.v, frame);
      expect(back.x).toBeCloseTo(sample.x, 6);
      expect(back.y).toBeCloseTo(sample.y, 6);
      expect(worldOffsetFromArenaCenter(sample.x, sample.y, frame)).toEqual({ dx: 1.25, dy: -0.75 });
    }

    // World yaw 0 (+X Red->Blue) -> screen 0 (right); +pi/2 (North) -> screen -pi/2 (up)
    expect(worldYawToScreenRad(0)).toBe(0);
    expect(worldYawToScreenRad(Math.PI / 2)).toBeCloseTo(-Math.PI / 2, 6);
    expect(worldYawToScreenRad(-Math.PI / 2)).toBeCloseTo(Math.PI / 2, 6);
  });
});
