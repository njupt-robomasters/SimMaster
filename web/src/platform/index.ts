import type { WebGlPlatformAdapter, WebGlPlatformProfile } from './types';
import { WSL_WEBGL_ADAPTER } from './wsl/webgl';

export type { WebGlPlatformAdapter, WebGlPlatformProfile } from './types';

const WEBGL_PLATFORM_ADAPTERS: readonly WebGlPlatformAdapter[] = [WSL_WEBGL_ADAPTER];

const DEFAULT_PLATFORM_ID = 'default';

export type WebGlRendererInfoContext = Pick<
  WebGL2RenderingContext,
  'getExtension' | 'getParameter' | 'RENDERER'
>;

function normalizeRendererName(rendererName: string | null | undefined): string | null {
  if (typeof rendererName !== 'string') return null;
  const trimmed = rendererName.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function readWebGlRendererName(
  gl: WebGlRendererInfoContext | null | undefined,
): string | null {
  if (!gl) return null;
  try {
    const debugExt = gl.getExtension('WEBGL_debug_renderer_info');
    if (debugExt) {
      const unmasked = gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL);
      const normalizedUnmasked = normalizeRendererName(
        typeof unmasked === 'string' ? unmasked : null,
      );
      if (normalizedUnmasked) return normalizedUnmasked;
    }
    const fallback = gl.getParameter(gl.RENDERER);
    return normalizeRendererName(typeof fallback === 'string' ? fallback : null);
  } catch {
    return null;
  }
}

export function resolveWebGlPlatformProfileForRenderer(
  rendererName: string | null | undefined,
): WebGlPlatformProfile {
  const normalized = normalizeRendererName(rendererName);
  const matched = WEBGL_PLATFORM_ADAPTERS.find((adapter) => adapter.matches(normalized));
  if (matched) {
    return {
      platformId: matched.id,
      rendererName: normalized,
      supportsTimerQueries: matched.supportsTimerQueries,
    };
  }
  return {
    platformId: DEFAULT_PLATFORM_ID,
    rendererName: normalized,
    supportsTimerQueries: true,
  };
}

export function resolveWebGlPlatformProfile(
  gl: Pick<WebGL2RenderingContext, 'getExtension' | 'getParameter' | 'RENDERER'> | null | undefined,
): WebGlPlatformProfile {
  return resolveWebGlPlatformProfileForRenderer(readWebGlRendererName(gl));
}
