import type * as THREE from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { FrameTelemetry } from '../FrameTelemetry';

afterEach(() => vi.restoreAllMocks());

function timerFixture() {
  const ext = { TIME_ELAPSED_EXT: 1, GPU_DISJOINT_EXT: 2 };
  const gl = {
    QUERY_RESULT_AVAILABLE: 3,
    QUERY_RESULT: 4,
    getExtension: () => ext,
    getParameter: vi.fn(() => false),
    getQueryParameter: vi.fn((_query: object, param: number): number | boolean => param === 3 ? true : 7_000_000),
    createQuery: vi.fn(() => ({})),
    beginQuery: vi.fn(),
    endQuery: vi.fn(),
    deleteQuery: vi.fn(),
  };
  const telemetry = new FrameTelemetry();
  telemetry.attach({ getContext: () => gl } as unknown as THREE.WebGLRenderer);
  const now = vi.spyOn(performance, 'now');
  return {
    telemetry, gl,
    draw(time: number) {
      now.mockReturnValue(time);
      telemetry.beginFrame(null);
      telemetry.beginWork();
      now.mockReturnValue(time + 3);
      telemetry.endWork();
    },
    stats() { return telemetry.stats('three-webgl2', { backendBadge: 'WebGL2', gpuName: 'Test' }, 'arena'); },
  };
}

it('uses CPU time until a GPU timer completes and ignores disjoint results', () => {
  const { telemetry, gl, draw, stats } = timerFixture();
  draw(100);
  expect(stats().renderWorkMs).toBe(3);
  draw(120);
  expect(stats().renderWorkMs).toBe(7);
  gl.getParameter.mockReturnValue(true);
  gl.getQueryParameter.mockImplementation((_query, param) => param === 3 ? true : 20_000_000);
  draw(140);
  expect(stats().renderWorkMs).toBe(7);
  expect(gl.deleteQuery).toHaveBeenCalledTimes(2);
  telemetry.dispose();
  expect(gl.deleteQuery).toHaveBeenCalledTimes(3);
  expect(stats().renderWorkMs).toBeNull();
});

it('bounds in-flight timer queries and distinguishes WebGPU per-frame draws from cumulative calls', () => {
  const { telemetry, gl, draw, stats } = timerFixture();
  gl.getQueryParameter.mockReturnValue(false);
  for (let count = 0; count < 8; ++count) draw(count * 20);
  expect(gl.createQuery).toHaveBeenCalledTimes(6);
  expect(gl.beginQuery).toHaveBeenCalledTimes(6);
  expect(gl.endQuery).toHaveBeenCalledTimes(6);
  telemetry.recordDraw({ info: { render: { calls: 81, triangles: 340 } } });
  expect(stats()).toMatchObject({ drawCalls: 81, triangles: 340 });
  telemetry.recordDraw({ info: { render: { calls: 90, drawCalls: 9, triangles: 42 } } });
  expect(stats()).toMatchObject({ drawCalls: 9, triangles: 42 });
  telemetry.dispose();
  expect(gl.deleteQuery).toHaveBeenCalledTimes(6);
});
