import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as THREE from 'three';
import {
  readWebGlRendererName,
  resolveWebGlPlatformProfile,
  resolveWebGlPlatformProfileForRenderer,
  type WebGlRendererInfoContext,
} from '@/platform';
import { FrameTelemetry } from '@/render/three/FrameTelemetry';

const GL_RENDERER = 0x1f01;
const UNMASKED_RENDERER_WEBGL = 0x9246;
const TIME_ELAPSED_EXT = 0x88bf;
const GPU_DISJOINT_EXT = 0x8fbb;
const QUERY_RESULT = 0x8866;
const QUERY_RESULT_AVAILABLE = 0x8867;

interface MockWebGlContextOptions {
  unmaskedRenderer?: string | null;
  fallbackRenderer?: string | null;
  hasDebugRendererInfo?: boolean;
  gpuElapsedNs?: number;
}

function createMockWebGl2Context(options: MockWebGlContextOptions) {
  const requestedExtensions: string[] = [];
  const {
    unmaskedRenderer = null,
    fallbackRenderer = 'WebKit WebGL',
    hasDebugRendererInfo = true,
    gpuElapsedNs = 2_500_000,
  } = options;

  const gl = {
    RENDERER: GL_RENDERER,
    QUERY_RESULT,
    QUERY_RESULT_AVAILABLE,
    createQuery: vi.fn(() => ({ id: 'query' })),
    beginQuery: vi.fn(),
    endQuery: vi.fn(),
    deleteQuery: vi.fn(),
    getQueryParameter: vi.fn((_query: unknown, pname: number) => {
      if (pname === QUERY_RESULT_AVAILABLE) return true;
      if (pname === QUERY_RESULT) return gpuElapsedNs;
      return 0;
    }),
    getExtension: vi.fn((name: string) => {
      requestedExtensions.push(name);
      if (name === 'WEBGL_debug_renderer_info') {
        return hasDebugRendererInfo ? { UNMASKED_RENDERER_WEBGL } : null;
      }
      if (name === 'EXT_disjoint_timer_query_webgl2') {
        return { TIME_ELAPSED_EXT, GPU_DISJOINT_EXT };
      }
      return null;
    }),
    getParameter: vi.fn((pname: number) => {
      if (pname === UNMASKED_RENDERER_WEBGL) return unmaskedRenderer;
      if (pname === GL_RENDERER) return fallbackRenderer;
      if (pname === GPU_DISJOINT_EXT) return false;
      return null;
    }),
  };

  return { gl, requestedExtensions };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('resolveWebGlPlatformProfileForRenderer (WSLg adapter)', () => {
  it('identifies WSLg Mesa Gallium D3D12 renderers and disables WebGL2 timer queries', () => {
    const wslRenderers = [
      'D3D12 (NVIDIA GeForce RTX 4060 Ti)',
      'D3D12 (AMD Radeon(TM) Graphics)',
      'ANGLE (Microsoft Corporation, D3D12 (NVIDIA GeForce RTX 4060 Ti), OpenGL 4.6)',
      'ANGLE (Microsoft Corporation, D3D12 (AMD Radeon(TM) Graphics), OpenGL ES 3.1)',
    ];

    for (const rendererName of wslRenderers) {
      expect(resolveWebGlPlatformProfileForRenderer(rendererName)).toEqual({
        platformId: 'wsl',
        rendererName,
        supportsTimerQueries: false,
      });
    }
  });

  it('keeps timer queries enabled on native Windows ANGLE, Linux Mesa/NVIDIA, and macOS Metal', () => {
    const nativeRenderers = [
      'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Ti Direct3D11 vs_5_0 ps_5_0)',
      'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Ti Direct3D11 vs_5_0 ps_5_0, D3D11)',
      'NVIDIA GeForce RTX 4060 Ti/PCIe/SSE2',
      'Mesa Intel(R) UHD Graphics 770 (ADL-S GT1)',
      'AMD Radeon RX 7900 XTX (radeonsi, navi31, LLVM 18.1.3, DRM 3.57)',
      'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)',
    ];

    for (const rendererName of nativeRenderers) {
      expect(resolveWebGlPlatformProfileForRenderer(rendererName)).toEqual({
        platformId: 'default',
        rendererName,
        supportsTimerQueries: true,
      });
    }
  });

  it('handles null, undefined, and blank renderer strings as default profile', () => {
    for (const value of [null, undefined, '', '   ']) {
      expect(resolveWebGlPlatformProfileForRenderer(value)).toEqual({
        platformId: 'default',
        rendererName: null,
        supportsTimerQueries: true,
      });
    }
  });
});

describe('readWebGlRendererName & resolveWebGlPlatformProfile', () => {
  it('prefers WEBGL_debug_renderer_info unmasked renderer and falls back to gl.RENDERER', () => {
    const unmasked = createMockWebGl2Context({
      unmaskedRenderer: '  D3D12 (NVIDIA GeForce RTX 4060 Ti)  ',
      fallbackRenderer: 'WebKit WebGL',
    });
    expect(readWebGlRendererName(unmasked.gl as unknown as WebGlRendererInfoContext)).toBe(
      'D3D12 (NVIDIA GeForce RTX 4060 Ti)',
    );
    expect(resolveWebGlPlatformProfile(unmasked.gl as unknown as WebGlRendererInfoContext)).toEqual({
      platformId: 'wsl',
      rendererName: 'D3D12 (NVIDIA GeForce RTX 4060 Ti)',
      supportsTimerQueries: false,
    });

    const fallbackOnly = createMockWebGl2Context({
      hasDebugRendererInfo: false,
      fallbackRenderer: 'D3D12 (AMD Radeon(TM) Graphics)',
    });
    expect(readWebGlRendererName(fallbackOnly.gl as unknown as WebGlRendererInfoContext)).toBe(
      'D3D12 (AMD Radeon(TM) Graphics)',
    );
    expect(resolveWebGlPlatformProfile(fallbackOnly.gl as unknown as WebGlRendererInfoContext)).toEqual({
      platformId: 'wsl',
      rendererName: 'D3D12 (AMD Radeon(TM) Graphics)',
      supportsTimerQueries: false,
    });

    expect(resolveWebGlPlatformProfile(null)).toEqual({
      platformId: 'default',
      rendererName: null,
      supportsTimerQueries: true,
    });
  });
});

describe('FrameTelemetry WebGL2 platform timer-query policy', () => {
  it('skips EXT_disjoint_timer_query_webgl2 on WSLg D3D12 contexts and falls back cleanly to CPU renderWorkMs', () => {
    let now = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => now);

    const wsl = createMockWebGl2Context({
      unmaskedRenderer: 'ANGLE (Microsoft Corporation, D3D12 (NVIDIA GeForce RTX 4060 Ti), OpenGL ES 3.1)',
    });
    const telemetry = new FrameTelemetry();
    telemetry.attach({ getContext: () => wsl.gl } as unknown as THREE.WebGLRenderer);

    telemetry.beginWork();
    now += 4.25;
    telemetry.endWork();

    expect(wsl.requestedExtensions).not.toContain('EXT_disjoint_timer_query_webgl2');
    expect(wsl.gl.createQuery).not.toHaveBeenCalled();
    expect(wsl.gl.beginQuery).not.toHaveBeenCalled();
    expect(wsl.gl.endQuery).not.toHaveBeenCalled();

    const stats = telemetry.stats(
      'three-webgl2',
      { backendBadge: 'Three.js · WebGL2', gpuName: 'D3D12 (NVIDIA GeForce RTX 4060 Ti)' },
      'rmul_2026',
    );
    expect(stats.renderWorkMs).toBe(4.25);
  });

  it('enables EXT_disjoint_timer_query_webgl2 on native GPU contexts and reports GPU renderWorkMs when available', () => {
    let now = 200;
    vi.spyOn(performance, 'now').mockImplementation(() => now);

    const native = createMockWebGl2Context({
      unmaskedRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Ti Direct3D11 vs_5_0 ps_5_0)',
      gpuElapsedNs: 2_750_000,
    });
    const telemetry = new FrameTelemetry();
    telemetry.attach({ getContext: () => native.gl } as unknown as THREE.WebGLRenderer);

    telemetry.beginWork();
    now += 5.5;
    telemetry.endWork();

    expect(native.requestedExtensions).toContain('EXT_disjoint_timer_query_webgl2');
    expect(native.gl.createQuery).toHaveBeenCalledTimes(1);
    expect(native.gl.beginQuery).toHaveBeenCalledWith(TIME_ELAPSED_EXT, expect.anything());
    expect(native.gl.endQuery).toHaveBeenCalledWith(TIME_ELAPSED_EXT);

    // Before query readback completes, CPU work time is reported.
    expect(
      telemetry.stats(
        'three-webgl2',
        { backendBadge: 'Three.js · WebGL2', gpuName: 'NVIDIA GeForce RTX 4060 Ti' },
        'rmul_2026',
      ).renderWorkMs,
    ).toBe(5.5);

    // Next frame polls the completed GPU timer query and switches renderWorkMs to GPU time.
    telemetry.beginWork();
    now += 5.0;
    telemetry.endWork();

    expect(native.gl.deleteQuery).toHaveBeenCalledTimes(1);
    expect(
      telemetry.stats(
        'three-webgl2',
        { backendBadge: 'Three.js · WebGL2', gpuName: 'NVIDIA GeForce RTX 4060 Ti' },
        'rmul_2026',
      ).renderWorkMs,
    ).toBe(2.75);
  });
});
