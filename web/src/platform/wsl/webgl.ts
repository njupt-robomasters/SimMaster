import type { WebGlPlatformAdapter } from '../types';

/**
 * WSLg Mesa Gallium D3D12 (reporting `D3D12 (<adapter>)`) can deadlock the Chromium
 * GPU main thread in `futex_do_wait` on `GL_TIME_ELAPSED` timestamp query fences
 * across LRU arena eviction reloads, tripping the GPU watchdog (`exit_code=512`).
 * Skip `EXT_disjoint_timer_query_webgl2` here and fall back to CPU work timing.
 */
export const WSL_WEBGL_ADAPTER: WebGlPlatformAdapter = {
  id: 'wsl',
  matches: (rendererName) => typeof rendererName === 'string' && /\bD3D12\s*\(/i.test(rendererName),
  supportsTimerQueries: false,
};
