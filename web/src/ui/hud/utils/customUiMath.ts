import type { RenderBackendId, SightGraphicPrimitive } from '@/contracts';

export const HUD_VIRTUAL_WIDTH = 1920;
export const HUD_VIRTUAL_HEIGHT = 1080;

export const TACTICAL_COLORS = {
  obsidian: '#070B12',
  surface: 'rgba(15, 22, 34, 0.80)',
  surfaceDeep: 'rgba(11, 16, 26, 0.92)',
  surfaceElevated: 'rgba(23, 34, 51, 0.88)',
  border: '#334964',
  borderSoft: '#24354B',
  red: '#E63946',
  redBright: '#FF5A63',
  redSoft: 'rgba(230, 57, 70, 0.25)',
  blue: '#00B4D8',
  blueBright: '#38BDF8',
  blueSoft: 'rgba(0, 180, 216, 0.25)',
  amber: '#F4A261',
  gold: '#F4C461',
  green: '#2ECC71',
  greenBright: '#36D97C',
  ice: '#89F3FF',
  textPrimary: '#F1F6FC',
  textSecondary: '#95ABC6',
  textDim: '#5F7591',
} as const;

/**
 * Matches `OfficialArenaHudView.UpdateOfficialCanvasScale()`:
 * continuous 1920x1080 uniform scale clamped to [0.5, 2.0].
 */
export function computeHudScale(viewportWidth: number, viewportHeight: number): number {
  if (!Number.isFinite(viewportWidth) || !Number.isFinite(viewportHeight) || viewportWidth <= 0 || viewportHeight <= 0) {
    return 1;
  }
  return Math.max(0.5, Math.min(2.0, Math.min(viewportWidth / HUD_VIRTUAL_WIDTH, viewportHeight / HUD_VIRTUAL_HEIGHT)));
}

/**
 * Official 9-color RoboMaster 0x0301 Custom UI palette.
 * Color index 0 is faction primary (red `#FF4949` for Red, `#4398FF` for Blue).
 */
export const CUSTOM_UI_PALETTE: readonly string[] = [
  '#FF4949', // 0: Team primary (Red/Blue)
  '#FFEB36', // 1: Yellow
  '#AFF72B', // 2: Green
  '#FF932D', // 3: Orange
  '#BC54C4', // 4: Purple
  '#FF7BAA', // 5: Pink
  '#44ECF1', // 6: Cyan
  '#000000', // 7: Black
  '#FFFFFF', // 8: White
] as const;

export const CUSTOM_UI_BLUE_PRIMARY = '#4398FF';

export function getCustomUiColor(colorIndex: number, isBlueTeam: boolean): string {
  const safeIndex = Math.max(0, Math.min(CUSTOM_UI_PALETTE.length - 1, Math.trunc(colorIndex)));
  if (safeIndex === 0 && isBlueTeam) return CUSTOM_UI_BLUE_PRIMARY;
  return CUSTOM_UI_PALETTE[safeIndex];
}

export function sortCustomUiGraphics(
  graphics: readonly SightGraphicPrimitive[],
): SightGraphicPrimitive[] {
  return graphics
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      if (a.item.layer !== b.item.layer) return a.item.layer - b.item.layer;
      if (a.item.name !== b.item.name) return a.item.name - b.item.name;
      return a.idx - b.idx;
    })
    .map((entry) => entry.item);
}

/** Converts 0x0301 wire coords (1920x1080 bottom-left origin) to top-left Canvas2D coords. */
export function customUiToCanvasPoint(x: number, y: number): { x: number; y: number } {
  return { x, y: HUD_VIRTUAL_HEIGHT - y };
}

/** Computes arc endpoint in 1920x1080 Canvas2D space (0 deg = 12 o'clock, clockwise). */
export function customUiArcPoint(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  degrees: number,
): { x: number; y: number } {
  const rad = (degrees * Math.PI) / 180;
  return {
    x: cx + rx * Math.sin(rad),
    y: cy - ry * Math.cos(rad),
  };
}

export interface VirtualViewportTransform {
  scale: number;
  offsetX: number;
  offsetY: number;
}

export function computeVirtualViewportTransform(
  width: number,
  height: number,
): VirtualViewportTransform {
  if (width <= 0 || height <= 0) {
    return { scale: 1, offsetX: 0, offsetY: 0 };
  }
  const scale = Math.min(width / HUD_VIRTUAL_WIDTH, height / HUD_VIRTUAL_HEIGHT);
  return {
    scale,
    offsetX: (width - HUD_VIRTUAL_WIDTH * scale) * 0.5,
    offsetY: (height - HUD_VIRTUAL_HEIGHT * scale) * 0.5,
  };
}

/**
 * Generates an SVG path for OfficialMyRobotBadge's left-side golden EXP arc:
 * spans 128° -> 128° + 112° * clamp(ratio, 0, 1) in standard SVG coordinates (0° = +X, CW).
 */
export function computeExpArcPath(
  cx: number,
  cy: number,
  radius: number,
  ratio: number,
  startDeg = 128,
  maxSweepDeg = 112,
): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  if (clamped <= 1e-4) return '';
  const sweep = maxSweepDeg * clamped;
  const endDeg = startDeg + sweep;
  const sRad = (startDeg * Math.PI) / 180;
  const eRad = (endDeg * Math.PI) / 180;
  const x0 = cx + Math.cos(sRad) * radius;
  const y0 = cy + Math.sin(sRad) * radius;
  const x1 = cx + Math.cos(eRad) * radius;
  const y1 = cy + Math.sin(eRad) * radius;
  const largeArc = sweep > 180 ? 1 : 0;
  return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${radius.toFixed(2)} ${radius.toFixed(2)} 0 ${largeArc} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

export function computeSlantedPolygon(slantPx: number): string {
  const s = Math.abs(slantPx);
  if (slantPx >= 0) {
    return `polygon(${s}px 0, 100% 0, calc(100% - ${s}px) 100%, 0 100%)`;
  }
  return `polygon(0 0, calc(100% - ${s}px) 0, 100% 100%, ${s}px 100%)`;
}

export function isKeyActive(
  activeKeys: ReadonlySet<string> | Readonly<Record<string, boolean>> | undefined,
  code: string,
): boolean {
  if (!activeKeys) return false;
  if (activeKeys instanceof Set) return activeKeys.has(code);
  return Boolean((activeKeys as Readonly<Record<string, boolean>>)[code]);
}

export function formatRenderBackendBadge(
  backendId: RenderBackendId,
  customBadge?: string,
): string {
  if (customBadge && customBadge.includes('·')) {
    return customBadge.replace(/\bSimRender\b/gi, '光追渲染器');
  }
  switch (backendId) {
    case 'three-webgpu':
      return 'Three.js · WebGPU';
    case 'three-webgl2':
      return 'Three.js · WebGL2';
    case 'simrender-shm':
      return customBadge ? `光追渲染器 · ${customBadge}` : '光追渲染器 · D3D12';
    case 'wgpu-native':
      return 'wgpu · Native';
  }
}

export function formatRttMs(rttMs: number | undefined): string {
  if (rttMs === undefined || !Number.isFinite(rttMs) || rttMs < 0) return '-- ms';
  if (rttMs < 1) return '<1 ms';
  return `${Math.round(rttMs)} ms`;
}
