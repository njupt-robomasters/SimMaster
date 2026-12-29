import { describe, expect, it } from 'vitest';
import { RenderFrameEncoder, RENDER_FRAME_MAGIC } from '../RenderFrameEncoder';
import { createSampleFrame } from './renderFrameFixture';

describe('SRF2 scene data', () => {
  it('carries the first full camera, sensor and named joints as Z-up floats', () => {
    const frame = createSampleFrame();
    frame.industrialCamera = { ...frame.mainCamera, fovDeg: 55 };
    const bytes = new RenderFrameEncoder().encode(frame, 18, 23);
    const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(d.getUint32(0, true)).toBe(RENDER_FRAME_MAGIC);
    expect(d.getUint32(4, true)).toBe(18);
    expect(d.getUint32(8, true)).toBe(23);
    expect(d.getUint8(12)).toBe(3);
    expect(d.getUint8(13)).toBe(1);
    expect(d.getUint16(14, true)).toBe(1);
    expect(d.getFloat64(16, true)).toBe(frame.timestampMs);
    expect(d.getFloat32(24, true)).toBe(8);
    expect(d.getFloat32(28, true)).toBe(-6);
    expect(d.getFloat32(32, true)).toBe(4);
    expect(d.getFloat32(24 + 48 + 36, true)).toBe(55);
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain('gimbal_yaw_joint');
    expect(text).toContain('gimbal_pitch_joint');
    expect(text).toContain('"redBaseOpening":0.5');
    expect(text).not.toContain('showOverheadHealthBars');
    expect(text).not.toContain('quality');
  });

  it('resets delta state on arena changes and observes in-place mutations of sleeping balls', () => {
    const encoder = new RenderFrameEncoder();
    const frame = createSampleFrame();
    frame.robots = [];
    const ball = frame.projectiles[0];
    ball.caliberMm = 42;
    ball.isResting = true;
    ball.luminous = true;
    const offset = 24 + 48;
    const full = encoder.encode(frame, 1, 1).slice();
    expect(Array.from(full.slice(offset, offset + 8))).toEqual([1, 0, 1, 0, 0, 0, 42, 1]);
    expect(encoder.encode(frame, 1, 2).length).toBe(offset + 4 + 2);
    ball.position.y = 3;
    expect(encoder.encode(frame, 1, 3).length).toBe(offset + 4 + 16 + 2);
    ball.luminous = false;
    expect(Array.from(encoder.encode(frame, 1, 4).slice(offset + 6, offset + 8))).toEqual([42, 0]);
    encoder.reset();
    expect(encoder.encode(frame, 2, 1).length).toBe(full.length);
    frame.projectiles = [];
    expect(encoder.encode(frame, 2, 2)[offset]).toBe(0);
  });

  it('rejects sizes outside the transport budget instead of wrapping field lengths', () => {
    const encoder = new RenderFrameEncoder();
    const frame = createSampleFrame();
    frame.robots[0].profileId = 'x'.repeat(65536);
    expect(() => encoder.encode(frame, 1, 1)).toThrow('Render string too long');
    frame.robots = [];
    frame.projectiles = Array.from({ length: 1501 }, () => ({ ...frame.projectiles[0], isResting: true }));
    expect(() => encoder.encode(frame, 1, 2)).toThrow('Render projectile capacity exceeded');
    frame.projectiles.length = 1;
    expect(encoder.encode(frame, 1, 3)[24 + 48 + 2]).toBe(1);
  });
});
